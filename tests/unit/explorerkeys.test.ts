// The keys of the explorer's nodes, as sent back to list what is below them.

import { expect, it } from 'vitest'
import { parseKey } from '@main/services/ExplorerService'

it('lists the tables, views and materialized views of a schema, whatever its name', () => {
  for (const schema of ['public', 'odd:name']) {
    expect(parseKey(`tables:${schema}`)).toEqual({ kind: 'schema-tables', schema })
    expect(parseKey(`views:${schema}`)).toEqual({ kind: 'schema-views', schema })
    expect(parseKey(`matviews:${schema}`)).toEqual({ kind: 'schema-matviews', schema })
  }
})
