-- 0007: citation order (M4, PLAN.md §12 steps 7 and 9).
--
-- An answer's text carries [n] markers; citation n of the message is the row with ordinal n.
-- Rows have random uuids, so without this column the order of a message's citations (and so
-- which marker points at which source) could not be reconstructed.
ALTER TABLE public.citations ADD COLUMN ordinal integer NOT NULL CHECK (ordinal >= 1);
ALTER TABLE public.citations
  ADD CONSTRAINT citations_message_ordinal_key UNIQUE (message_id, ordinal);
