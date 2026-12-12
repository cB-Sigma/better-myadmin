/**
 * Replication (`engine.feature('replication')`): the state of recovery, the standbys
 * that stream from this server, replication slots, publications and subscriptions. Columns are the
 * server's own, so a newer version shows what it added; a role without `pg_monitor` sees the rows
 * with the details of other roles' connections blank, as the views give them. What can be done to
 * publications, subscriptions and slots is in ./replication-actions.ts.
 */
import type {
  ReplicationActions,
  ReplicationReader,
  ReplicationReport,
  Session,
} from '@bettermyadmin/engine-api/server'
import { pg } from '../session.ts'
import { atLeast, major } from '../version.ts'
import { createReplicationActions } from './replication-actions.ts'
import { type AdminTable, adminTable, isTrue, run } from './run.ts'

export interface ReplicationState {
  /** A standby: it replays WAL and accepts no writes. */
  inRecovery: boolean
  /** The current write position of a primary. */
  currentLsn: string | null
  /** A standby: the last position received and the last replayed, and when. */
  receiveLsn: string | null
  replayLsn: string | null
  replayedAt: string | null
  replayPaused: boolean | null
  walLevel: string | null
  maxWalSenders: string | null
  maxReplicationSlots: string | null
  /** Whether WAL archiving is on ('on', 'off', 'always'). */
  archiveMode: string | null
}

export interface PgReplicationPort extends ReplicationReader, ReplicationActions {
  state(s: Session): Promise<ReplicationState>
  /** The connected standbys and other WAL receivers (pg_stat_replication). */
  senders(s: Session): Promise<AdminTable>
  /** This standby's own receiver (pg_stat_wal_receiver); no rows on a primary. */
  receiver(s: Session): Promise<AdminTable>
  slots(s: Session): Promise<AdminTable>
  /** The publications of the connection's database, with the number of tables in each. */
  publications(s: Session): Promise<AdminTable>
  /** The subscriptions of the connection's database; the connection string is not read. */
  subscriptions(s: Session): Promise<AdminTable>
}

/**
 * The receive and replay positions are read on a standby only: a primary that went through crash
 * recovery keeps reporting the last record that recovery replayed.
 */
const STATE = `
SELECT pg_catalog.pg_is_in_recovery(),
       CASE WHEN NOT pg_catalog.pg_is_in_recovery() THEN pg_catalog.pg_current_wal_lsn()::pg_catalog.text END,
       CASE WHEN pg_catalog.pg_is_in_recovery() THEN pg_catalog.pg_last_wal_receive_lsn()::pg_catalog.text END,
       CASE WHEN pg_catalog.pg_is_in_recovery() THEN pg_catalog.pg_last_wal_replay_lsn()::pg_catalog.text END,
       CASE WHEN pg_catalog.pg_is_in_recovery() THEN pg_catalog.pg_last_xact_replay_timestamp()::pg_catalog.text END,
       CASE WHEN pg_catalog.pg_is_in_recovery() THEN pg_catalog.pg_is_wal_replay_paused() END,
       pg_catalog.current_setting('wal_level', true),
       pg_catalog.current_setting('max_wal_senders', true),
       pg_catalog.current_setting('max_replication_slots', true),
       pg_catalog.current_setting('archive_mode', true)`

const SENDERS = `
SELECT r.*, pg_catalog.pg_wal_lsn_diff(r.sent_lsn, r.replay_lsn) AS replay_lag_bytes
  FROM pg_catalog.pg_stat_replication r ORDER BY r.application_name, r.pid`

/** The connection string of the receiver is left out: it can hold a password. */
const RECEIVER = `
SELECT w.pid, w.status, w.receive_start_lsn, w.receive_start_tli, w.written_lsn, w.flushed_lsn,
       w.received_tli, w.last_msg_send_time, w.last_msg_receipt_time, w.latest_end_lsn,
       w.latest_end_time, w.slot_name, w.sender_host, w.sender_port
  FROM pg_catalog.pg_stat_wal_receiver w`

const SLOTS = `
SELECT s.*,
       CASE WHEN NOT pg_catalog.pg_is_in_recovery()
            THEN pg_catalog.pg_wal_lsn_diff(pg_catalog.pg_current_wal_lsn(), s.restart_lsn) END AS retained_bytes
  FROM pg_catalog.pg_replication_slots s ORDER BY s.slot_name`

const PUBLICATIONS = `
SELECT p.*, pg_catalog.pg_get_userbyid(p.pubowner) AS owner,
       (SELECT pg_catalog.count(*) FROM pg_catalog.pg_publication_tables t WHERE t.pubname = p.pubname) AS tables
  FROM pg_catalog.pg_publication p ORDER BY p.pubname`

/** Columns every supported version has and every role may read (`subconninfo` is not). */
const subscriptionsSql = (v15: boolean) => `
SELECT u.subname AS name, pg_catalog.pg_get_userbyid(u.subowner) AS owner, u.subenabled AS enabled,
       u.subslotname AS slot, u.subsynccommit AS synchronous_commit, u.subpublications AS publications,
       ${v15 ? 'u.subtwophasestate AS two_phase, u.subdisableonerr AS disable_on_error,' : ''}
       st.pid, st.received_lsn, st.latest_end_lsn, st.last_msg_receipt_time
  FROM pg_catalog.pg_subscription u
  LEFT JOIN pg_catalog.pg_stat_subscription st ON st.subid = u.oid AND st.relid IS NULL
 WHERE u.subdbid = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database())
 ORDER BY u.subname`

export function createReplicationPort(): PgReplicationPort {
  const text = (v: string | boolean | null) => (typeof v === 'boolean' ? String(v) : v)
  const port: PgReplicationPort = {
    ...createReplicationActions(),
    /** Everything at once, one statement after the other on the same connection. */
    async report(s): Promise<ReplicationReport> {
      const state = await port.state(s)
      const sections: ReplicationReport['sections'] = []
      const add = async (id: string, label: string, read: (s: Session) => Promise<AdminTable>) => {
        sections.push({ id, label, table: await read(s) })
      }
      await add('senders', 'Standbys and other receivers', port.senders)
      await add('receiver', 'WAL receiver of this standby', port.receiver)
      await add('slots', 'Replication slots', port.slots)
      await add('publications', 'Publications', port.publications)
      await add('subscriptions', 'Subscriptions', port.subscriptions)
      return {
        state: Object.fromEntries(Object.entries(state).map(([k, v]) => [k, text(v)])),
        sections,
      }
    },
    async state(s) {
      const r = (await run(s, STATE, [], 'replication')).rows[0] ?? []
      return {
        inRecovery: isTrue(r[0]),
        currentLsn: r[1] ?? null,
        receiveLsn: r[2] ?? null,
        replayLsn: r[3] ?? null,
        replayedAt: r[4] ?? null,
        replayPaused: r[5] == null ? null : isTrue(r[5]),
        walLevel: r[6] ?? null,
        maxWalSenders: r[7] ?? null,
        maxReplicationSlots: r[8] ?? null,
        archiveMode: r[9] ?? null,
      }
    },
    senders: (s) => adminTable(s, SENDERS, [], 'replication'),
    receiver: (s) => adminTable(s, RECEIVER, [], 'replication'),
    slots: (s) => adminTable(s, SLOTS, [], 'replication'),
    publications: (s) => adminTable(s, PUBLICATIONS, [], 'replication'),
    subscriptions: (s) =>
      adminTable(s, subscriptionsSql(atLeast(pg(s).identity, major(15))), [], 'replication'),
  }
  return port
}
