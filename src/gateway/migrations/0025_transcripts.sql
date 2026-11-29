-- Transcript archive (board row 23.451, release 2). One row per shipped transcript file generation, one row per shipped
-- part of its bytes, and one state row per node. Additive. The bodies live in the HoardDB object store; Postgres holds
-- the index and the resume cursor. Only the transcript shipper (`ais gateway transcript-ship`) writes these tables.
CREATE TABLE IF NOT EXISTS ais_transcript_file (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  node             text NOT NULL,
  tool             text NOT NULL,
  identity         text NOT NULL,
  project_key      text NOT NULL,
  session_id       text NOT NULL,
  -- A file that shrank or changed before the shipped offset starts a new generation. Objects are never overwritten.
  generation       integer NOT NULL DEFAULT 0 CHECK (generation >= 0),
  rel_path         text NOT NULL,
  -- The resume cursor: end of the last shipped part. Only the shipper moves it, and only forward (compare and set).
  shipped_bytes    bigint NOT NULL DEFAULT 0 CHECK (shipped_bytes >= 0),
  -- SHA-256 of the first head_len bytes of the file (head_len is min(4096, first part)). A different value later means a rewrite.
  head_sha256      text,
  head_len         integer,
  first_event_at   timestamptz,
  last_event_at    timestamptz,
  last_shipped_at  timestamptz,
  -- Set on a generation that a newer generation replaced, with the reason.
  diverged_at      timestamptz,
  divergence       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (node, tool, identity, project_key, session_id, generation)
);
CREATE INDEX IF NOT EXISTS ais_transcript_file_last_event ON ais_transcript_file (last_event_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS ais_transcript_file_tool_identity ON ais_transcript_file (tool, identity, last_event_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS ais_transcript_file_session ON ais_transcript_file (session_id);

-- One row per part object. Parts of a file are contiguous: each start_offset equals the end_offset of the part before.
CREATE TABLE IF NOT EXISTS ais_transcript_part (
  file_id        bigint NOT NULL REFERENCES ais_transcript_file (id) ON DELETE CASCADE,
  start_offset   bigint NOT NULL CHECK (start_offset >= 0),
  end_offset     bigint NOT NULL,
  plain_bytes    bigint NOT NULL,
  object_bytes   bigint NOT NULL CHECK (object_bytes >= 0),
  lines          integer NOT NULL CHECK (lines >= 0),
  -- SHA-256 of the plain bytes of the part (before gzip).
  sha256         text NOT NULL,
  -- SHA-256 of the last min(4096, plain_bytes) bytes of the part. The shipper checks it again before it appends.
  tail_sha256    text NOT NULL,
  tail_len       integer NOT NULL CHECK (tail_len >= 0),
  object_key     text NOT NULL,
  first_event_at timestamptz,
  last_event_at  timestamptz,
  shipped_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (file_id, start_offset),
  CHECK (end_offset > start_offset),
  CHECK (plain_bytes = end_offset - start_offset)
);

-- Import progress and health of each node's shipper.
CREATE TABLE IF NOT EXISTS ais_transcript_node (
  node               text PRIMARY KEY,
  files_total        bigint NOT NULL DEFAULT 0,
  files_shipped      bigint NOT NULL DEFAULT 0,
  bytes_total        bigint NOT NULL DEFAULT 0,
  bytes_shipped      bigint NOT NULL DEFAULT 0,
  files_diverged     bigint NOT NULL DEFAULT 0,
  failures           bigint NOT NULL DEFAULT 0,
  last_error         text,
  last_error_at      timestamptz,
  last_ship_at       timestamptz,
  last_scan_at       timestamptz,
  import_started_at  timestamptz,
  -- Set once, by the first full pass that left nothing pending: the history import is done.
  import_complete_at timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now()
);
