-- Add optional replacement metadata and recover any values carried by the frame migration.
ALTER TABLE events ADD COLUMN conversation_op TEXT;
DROP TRIGGER events_no_update;
CREATE TEMP TABLE IF NOT EXISTS dsh_upgrade_conversation_ops (
  event_no INTEGER PRIMARY KEY,
  conversation_op TEXT NOT NULL
) STRICT;
UPDATE events SET conversation_op = carried.conversation_op
FROM temp.dsh_upgrade_conversation_ops AS carried WHERE events.event_no = carried.event_no;
DROP TABLE temp.dsh_upgrade_conversation_ops;

-- Only a recorded cold Segment can move its payload between codec 254 and an inline codec.
CREATE TRIGGER events_no_update BEFORE UPDATE ON events
WHEN NEW.event_no IS NOT OLD.event_no OR NEW.segment_id IS NOT OLD.segment_id OR NEW.seq IS NOT OLD.seq
  OR NEW.type IS NOT OLD.type OR NEW.time IS NOT OLD.time OR NEW.surface_op IS NOT OLD.surface_op
  OR NEW.source_seqs IS NOT OLD.source_seqs OR NEW.ignorable IS NOT OLD.ignorable
  OR NEW.conversation_op IS NOT OLD.conversation_op
  OR NOT EXISTS (SELECT 1 FROM cold_segments WHERE segment_id = OLD.segment_id)
  OR NOT ((OLD.codec IN (0, 1) AND NEW.codec = 254 AND length(NEW.data) = 0)
    OR (OLD.codec = 254 AND NEW.codec IN (0, 1)))
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;

DROP VIEW session_events;
CREATE VIEW session_events AS
  SELECT p.session_id, e.seq, e.type, e.time, e.surface_op, e.source_seqs, e.ignorable, e.codec, e.data,
    e.segment_id, e.event_no, e.conversation_op
  FROM session_segments p JOIN events e ON e.segment_id = p.segment_id AND e.seq < p.end_seq;
