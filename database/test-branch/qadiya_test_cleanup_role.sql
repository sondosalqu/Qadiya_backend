-- =====================================================================
--  TEST BRANCH ONLY — never run on the shared database or production.
--
--  The cleanup role of the API tests. Migration v4.9 refuses to delete a published case;
--  the only exception is this role, and only for cases numbered TEST-… . The app never
--  switches to it: only tests/api/fixtures.ts does (SET LOCAL ROLE, inside one transaction).
--  On a database without this role (shared, production) nobody passes that exception.
--
--  It can read and delete cases, nothing else. The cascade of the delete (persons, progress,
--  ledger …) runs as the owner of those tables, as every ON DELETE CASCADE does.
-- =====================================================================
BEGIN;
CREATE ROLE qadiya_test_cleanup NOLOGIN NOINHERIT;
GRANT qadiya_test_cleanup TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
GRANT SELECT, DELETE ON cases TO qadiya_test_cleanup;
COMMIT;
