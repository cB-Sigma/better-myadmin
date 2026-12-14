import { describe, expect, it } from 'vitest'
import { withDeclaredParams } from '../src/server/admin/explain.ts'
import { parseXml, planTree } from '../src/server/admin/showplan.ts'

const PLAN = `<?xml version="1.0" encoding="utf-16"?>
<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan" Version="1.5">
 <BatchSequence><Batch><Statements>
  <StmtSimple StatementText="SELECT v FROM t WHERE a &lt; 3 AND b = N&apos;x&apos;" StatementType="SELECT" StatementSubTreeCost="0.5" StatementEstRows="2">
   <QueryPlan CompileTime="4" DegreeOfParallelism="1">
    <MissingIndexes><MissingIndexGroup Impact="91.5"><MissingIndex Database="[d]" Schema="[dbo]" Table="[t]">
     <ColumnGroup Usage="EQUALITY"><Column Name="[b]"/></ColumnGroup>
     <ColumnGroup Usage="INEQUALITY"><Column Name="[a]"/></ColumnGroup>
     <ColumnGroup Usage="INCLUDE"><Column Name="[v]"/></ColumnGroup>
    </MissingIndex></MissingIndexGroup></MissingIndexes>
    <QueryTimeStats ElapsedTime="12" CpuTime="3"/>
    <RelOp NodeId="0" PhysicalOp="Nested Loops" LogicalOp="Inner Join" EstimateRows="2" EstimatedTotalSubtreeCost="0.5">
     <RunTimeInformation><RunTimeCountersPerThread Thread="0" ActualRows="4" ActualExecutions="1" ActualElapsedms="10"/></RunTimeInformation>
     <NestedLoops Optimized="0">
      <OuterReferences><ColumnReference Table="[t]" Column="id"/></OuterReferences>
      <RelOp NodeId="1" PhysicalOp="Index Seek" LogicalOp="Index Seek" EstimateRows="2" EstimatedTotalSubtreeCost="0.2">
       <RunTimeInformation><RunTimeCountersPerThread Thread="0" ActualRows="4" ActualExecutions="2" ActualElapsedms="6"/></RunTimeInformation>
       <IndexScan Ordered="1"><Object Database="[d]" Schema="[dbo]" Table="[t]" Index="[ix]" Alias="[x]"/>
        <SeekPredicates><SeekPredicateNew><SeekKeys><Prefix ScanType="EQ"><RangeColumns><ColumnReference Table="[t]" Alias="[x]" Column="b"/></RangeColumns><RangeExpressions><ScalarOperator ScalarString="N'x'"/></RangeExpressions></Prefix></SeekKeys></SeekPredicateNew></SeekPredicates>
        <Predicate><ScalarOperator ScalarString="[x].[a]&lt;(3)"/></Predicate>
       </IndexScan>
      </RelOp>
     </NestedLoops>
    </RelOp>
   </QueryPlan>
  </StmtSimple>
 </Statements></Batch></BatchSequence>
</ShowPlanXML>`

describe('the showplan reader', () => {
  it('reads elements, attributes and entities', () => {
    const doc = parseXml('<a x="1 &amp; 2" y=\'&#x41;\'><b/><c z="&lt;"></c></a>')
    const a = doc.children[0]
    expect(a?.attrs).toEqual({ x: '1 & 2', y: 'A' })
    expect(a?.children.map((c) => [c.name, c.attrs])).toEqual([
      ['b', {}],
      ['c', { z: '<' }],
    ])
  })

  it('makes the tree of a statement: operators, objects, conditions, times per loop, missing indexes', () => {
    const tree = planTree([PLAN], 'SELECT …', true)
    expect(tree.planningMs).toBe(4)
    expect(tree.executionMs).toBe(12)
    expect(tree.details['Missing Indexes']).toEqual([
      'CREATE INDEX … ON [d].[dbo].[t] ([b], [a]) INCLUDE ([v]) -- impact 91.5%',
    ])
    const root = tree.root
    expect(root.type).toBe('SELECT')
    expect(root.conditions.Statement).toBe("SELECT v FROM t WHERE a < 3 AND b = N'x'")
    const loops = root.children[0]
    expect(loops?.type).toBe('Nested Loops')
    expect(loops?.details['Logical Operation']).toBe('Inner Join')
    expect(loops?.conditions['Outer References']).toBe('t.id')
    expect(loops?.exclusiveMs).toBe(4)
    const seek = loops?.children[0]
    expect(seek).toMatchObject({ type: 'Index Seek', relation: 'dbo.t', alias: 'x', index: 'ix', rows: 2 })
    expect(seek?.actual).toEqual({ startupMs: null, totalMs: 6, rows: 2, loops: 2 })
    expect(seek?.conditions).toEqual({ 'Seek Predicates': "x.b = N'x'", Predicate: '[x].[a]<(3)' })
    expect(planTree([PLAN], 'SELECT …', false).root.children[0]?.actual).toBeNull()
  })

  it('declares the parameters of an estimated plan as variables', () => {
    expect(withDeclaredParams('SELECT @p0, @p1', ["it's", null])).toBe(
      "DECLARE @p0 nvarchar(max) = N'it''s', @p1 nvarchar(max) = NULL;\nSELECT @p0, @p1",
    )
    expect(withDeclaredParams('SELECT 1', [])).toBe('SELECT 1')
  })
})
