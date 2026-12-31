# Legacy data import and verification

The legacy import and verifier are retired. The `bin/import` tools and
historical recipes are archived at
[6f0273f9d66ca5ffcc4fa826e5deaa93d78aa6c6](https://github.com/TogetherWeOwn/two-web-next/commit/6f0273f9d66ca5ffcc4fa826e5deaa93d78aa6c6).
Retained archives remain subject to their approval holds. For current
procedures, see [database migrations and recovery](db-migrations.md) and the
[retention ledger](retention-ledger.md).

## Activity log compatibility

Current event activity rows use `{status: {before, after}}`. Existing
legacy activity rows can carry the Spatie `{attributes, old}` properties
shape. The [event re-edit baseline](event-reedit-baseline.md) reads both.
