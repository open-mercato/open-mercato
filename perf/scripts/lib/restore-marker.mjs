const MARKER_PREFIX = 'om-perf-restore:'

function quoteLiteral(text) {
  return `'${String(text).replace(/'/g, "''")}'`
}

function quoteIdentifier(name) {
  return `"${String(name).replace(/"/g, '""')}"`
}

export function restoreCommentSql(database, marker) {
  return `comment on database ${quoteIdentifier(database)} is ${quoteLiteral(`${MARKER_PREFIX}${JSON.stringify(marker)}`)};\n`
}

export function parseRestoreComment(text) {
  if (typeof text !== 'string' || !text.startsWith(MARKER_PREFIX)) return null
  try {
    const parsed = JSON.parse(text.slice(MARKER_PREFIX.length))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

export async function writeDatabaseMarker(sut, database, marker) {
  await sut.psql(restoreCommentSql(database, marker), { database })
}

export async function readDatabaseMarker(sut, database) {
  const rows = await sut.psqlJson("select shobj_description(oid, 'pg_database') as comment from pg_database where datname = current_database()", { database })
  return parseRestoreComment(rows[0]?.comment ?? null)
}

export function databaseMarkerProblem(localMarker, databaseMarker) {
  if (!databaseMarker) return 'the database carries no restore marker: it was not restored by this harness, or it was recreated since'
  if (databaseMarker.snapshotId !== localMarker.snapshotId || databaseMarker.restoredAt !== localMarker.restoredAt) {
    return `the database was restored as ${databaseMarker.snapshotId} at ${databaseMarker.restoredAt}, but perf/.state says ${localMarker.snapshotId} at ${localMarker.restoredAt}`
  }
  if (databaseMarker.loadRunId) return `run ${databaseMarker.loadRunId} already put load on this database since the restore`
  return null
}
