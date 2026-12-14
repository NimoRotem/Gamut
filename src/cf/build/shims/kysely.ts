/**
 * Bundled in place of `kysely` (wrangler `alias`): better-auth's own database layer. Auth here runs
 * on the Drizzle adapter (src/shared/lib/auth), so better-auth never builds a Kysely instance or
 * runs its migrations; only its dialect modules subclass these when they load.
 */
const unavailable = () => new Error('Kysely is not available in a Worker')

class Unavailable {
  constructor(..._args: unknown[]) {
    throw unavailable()
  }
}

function unavailableCall(): never {
  throw unavailable()
}

export {
  Unavailable as Kysely,
  Unavailable as CompiledQuery,
  Unavailable as DefaultQueryCompiler,
  Unavailable as SqliteAdapter,
  Unavailable as SqliteQueryCompiler,
  Unavailable as SqliteDialect,
  Unavailable as PostgresDialect,
  Unavailable as MysqlDialect,
  Unavailable as MssqlDialect,
  Unavailable as ColumnNode,
  Unavailable as ReferenceNode,
  Unavailable as SelectQueryNode,
  Unavailable as TableNode,
  unavailableCall as sql,
}
