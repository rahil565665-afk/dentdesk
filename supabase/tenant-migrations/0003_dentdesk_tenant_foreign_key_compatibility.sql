-- Remove stale tenant_id foreign keys from pre-CounselDesk operational tables.
-- Each firm has an independent database; tenant_id is a scoped identifier in that
-- database, not a foreign key to a legacy platform table or the current firm row.
-- Keep call_id and last_call_id references intact.
DO $migration$
DECLARE
  legacy_constraint record;
BEGIN
  FOR legacy_constraint IN
    SELECT table_class.relname AS table_name, constraint_row.conname AS constraint_name
    FROM pg_constraint AS constraint_row
    JOIN pg_class AS table_class ON table_class.oid = constraint_row.conrelid
    JOIN pg_namespace AS table_schema ON table_schema.oid = table_class.relnamespace
    JOIN pg_attribute AS table_column
      ON table_column.attrelid = table_class.oid
     AND table_column.attnum = ANY(constraint_row.conkey)
    WHERE constraint_row.contype = 'f'
      AND cardinality(constraint_row.conkey) = 1
      AND cardinality(constraint_row.confkey) = 1
      AND table_schema.nspname = 'public'
      AND table_class.relname IN ('call_logs', 'conversation_messages', 'receptionist_appointments')
      AND table_column.attname = 'tenant_id'
  LOOP
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', legacy_constraint.table_name, legacy_constraint.constraint_name);
  END LOOP;
END
$migration$;

INSERT INTO public.dentdesk_schema_version(version) VALUES (3)
ON CONFLICT (version) DO NOTHING;
