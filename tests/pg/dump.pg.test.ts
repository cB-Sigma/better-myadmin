import { describe, expect, it } from 'vitest'
import { firstDifference, normaliseDump } from './support/dump.ts'

// pure: what the O1 comparison removes from a pg_dump, and what it must keep
describe('normaliseDump', () => {
  const dump = (key: string, version: string) =>
    [
      '--',
      '-- PostgreSQL database dump',
      '--',
      '',
      `\\restrict ${key}`,
      '',
      `-- Dumped from database version ${version}`,
      `-- Dumped by pg_dump version ${version}`,
      '',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'SET idle_in_transaction_session_timeout = 0;',
      'SET transaction_timeout = 0;',
      "SET client_encoding = 'UTF8';",
      'SET standard_conforming_strings = on;',
      "SELECT pg_catalog.set_config('search_path', '', false);",
      'SET check_function_bodies = false;',
      'SET xmloption = content;',
      'SET client_min_messages = warning;',
      'SET row_security = off;',
      '',
      "SET default_tablespace = '';",
      '',
      'SET default_table_access_method = heap;',
      '',
      'CREATE TABLE public.t (',
      "    note text DEFAULT 'SET statement_timeout = 0;'::text",
      ');',
      '',
      '',
      `\\unrestrict ${key}`,
      '',
    ].join('\n')

  it('makes two dumps of the same schema equal, whatever the key and the version', () => {
    const a = normaliseDump(dump('abcDEF123', '17.4 (Debian 17.4-1.pgdg13+1)'))
    const b = normaliseDump(dump('zzz999', '19.0'))
    expect(a).toBe(b)
    expect(a).not.toMatch(/restrict|Dumped|client_encoding/)
  })

  it('keeps the settings that are part of how objects are created, and statements that only look like the preamble', () => {
    const a = normaliseDump(dump('k', '17.4'))
    expect(a).toContain("SET default_tablespace = '';")
    expect(a).toContain('SET default_table_access_method = heap;')
    expect(a).toContain("note text DEFAULT 'SET statement_timeout = 0;'::text")
  })

  it('reports the first line that differs', () => {
    expect(firstDifference('a\nb\nc', 'a\nb\nc')).toBeNull()
    expect(firstDifference('a\nb\nc', 'a\nX\nc')).toContain('first difference at line 2')
  })
})
