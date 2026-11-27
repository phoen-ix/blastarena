-- Nothing to undo: the unlocks 049 added cannot be told apart from those made when an account was
-- created, and taking them back would also strip what players have equipped. A no-op statement,
-- as every migration file must hold one (sqlStatementParser.test.ts).
SELECT 1;
