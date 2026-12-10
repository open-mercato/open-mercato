import { mkdtemp, mkdir, readFile, writeFile, readdir, rm, chmod, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { getBackupStatus } from '../lib/engine/status'
import { trustedPartialStatus } from '../lib/engine/partial-trust'
import { restoreBackup } from '../lib/engine/restore'
import { exerciseBackup } from '../lib/engine/exercise'
import type { RestoreTarget } from '../lib/engine/types'
import { createBackup, type CreateBackupOptions } from '../lib/engine/create'
import { verifyBackup as verifyNativeBackup, type VerifyBackupOptions } from '../lib/engine/verify'
import { encryptBytes, decryptBytes, generateX25519Identity, identityToRecipient } from '../lib/engine/crypto'
import { classifyBoundary, samePhysicalDatabase } from '../lib/engine/snapshot'
import { partialBackupDigest } from '../lib/engine/partial-trust'
import { BackupError } from '../lib/engine/errors'
import { Journal } from '../lib/engine/journal'
import type { BackupSource, Entity, Snapshot } from '../lib/engine/types'

const fixtureSchemaInspector=async(source:AsyncIterable<Uint8Array>)=>{for await(const block of source){void block}}
const verifyBackup=(options:VerifyBackupOptions)=>verifyNativeBackup({...options,schemaInspector:fixtureSchemaInspector})
const identity = { clusterIncarnation: 'test-cluster', databaseOid: '100', serverMajor: 16, encoding: 'UTF8', collation: 'C' }
const evidence = { xmax: '100000000000', xipList: [] as string[] }
const entity = (key: string): Entity => ({ key, schema: 'public', table: key, columns: ['id','secret'], label: 'protected entity', estimatedRows: '2', estimatedBytes: '64', primaryKeys: ['id'] })
const catalogDigest = createHash('sha256').update('catalog').digest('hex')
function source(options: { fail?: string; xmax?: string; opened?: string[]; identity?: typeof identity } = {}): BackupSource {
  return {
    async open(): Promise<Snapshot> {
      return {
        identity: options.identity ?? identity, evidence: { ...evidence, xmax: options.xmax ?? evidence.xmax }, catalogDigest, migrationFingerprint: catalogDigest, entities: [entity('e0001'), entity('e0002')], foreignKeys: [],
        async *schema(section) { yield Buffer.from(`${section} fixture`) },
        async *chunks(row) {
          options.opened?.push(row.key)
          if (options.fail === row.key) throw new Error('fixture interruption')
          yield { sequence: 0, rows: '2', stream: (async function* () { yield Buffer.from(`sensitive-data-${row.key}`) })() }
        },
        async sequences() { return [] }, async boundary() { return { identity, evidence } }, async close() {},
      }
    }, async close() {},
  }
}

describe('encrypted recovery artifacts', () => {
  let root: string
  let primary: string
  let escrow: string
  let recipients: string[]
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'om-backup-test-')); await chmod(root, 0o700)
    primary = await generateX25519Identity(); escrow = await generateX25519Identity()
    recipients = [await identityToRecipient(primary), await identityToRecipient(escrow)]
  })
  afterEach(async () => { await rm(root, { recursive: true, force: true }) })
  const options = () => ({ source: source(), output: join(root, 'out'), workspace: join(root, 'workspace'), recipients, reserveBytes: 0n, jobs: 1 })
  test('age ciphertext decrypts using offline escrow alone and rejects wrong identities', async () => {
    const encoded = await encryptBytes(Buffer.from('private fixture'), recipients)
    expect(encoded.toString()).not.toContain('private fixture')
    expect((await decryptBytes(encoded, [escrow])).toString()).toBe('private fixture')
    await expect(decryptBytes(encoded, [await generateX25519Identity()])).rejects.toThrow('BACKUP_AUTHENTICATION')
  })
  test('creates a fully encrypted artifact, verifies every chunk and reveals no entity names in manifest', async () => {
    const result = await createBackup(options())
    const artifact = await verifyBackup({ artifact: result.artifactPath, trustedManifestSha256: result.manifestSha256, identities: [escrow] })
    expect(artifact.index.chunks).toHaveLength(4)
    expect(artifact.index.entities).toHaveLength(2)
    expect((await readFile(join(result.artifactPath, 'manifest.json'),'utf8'))).not.toContain('sensitive-data')
    expect(await readdir(result.artifactPath)).not.toContain('journal.jsonl')
  })
  test('rejects a swapped manifest and a corrupted final chunk even with a correct identity', async () => {
    const result = await createBackup(options())
    await expect(verifyBackup({ artifact: result.artifactPath, trustedManifestSha256: 'a'.repeat(64), identities: [escrow] })).rejects.toThrow('MANIFEST_TRUST')
    const path = join(result.artifactPath, 'data/e0002/0.chunk')
    const encoded = await readFile(path); encoded[encoded.length - 1] ^= 1; await writeFile(path, encoded)
    await expect(verifyBackup({ artifact: result.artifactPath, trustedManifestSha256: result.manifestSha256, identities: [escrow] })).rejects.toThrow()
  })
  test('retains encrypted checkpoints after failure and resumes without reading completed entities again', async () => {
    const opened: string[] = []
    await expect(createBackup({ ...options(), source: source({ fail: 'e0002' }) })).rejects.toThrow('BACKUP_CREATE_FAILED')
    const partial = (await readdir(join(root, 'out'))).find((value) => value.endsWith('.partial'))!
    const backupId = partial.slice(1, -8)
    const result = await createBackup({ ...options(), source: source({ opened }), resume: backupId })
    expect(opened).toEqual(['e0002'])
    await expect(verifyBackup({ artifact: result.artifactPath, trustedManifestSha256: result.manifestSha256, identities: [escrow] })).resolves.toHaveProperty('index.consistency', 'quiesced')
  })
  test('bounds local encrypted staging and resumes after an unacknowledged chunk upload', async () => {
    const output = join(root, 'out')
    const remote = new Map<string, Buffer>()
    let rejectUpload = true
    let peakChunks = 0
    const chunkStorage: NonNullable<CreateBackupOptions['chunkStorage']> = {
      async upload(backupId, chunk, localPath) {
        const workspace = join(output, `.${backupId}.partial`)
        peakChunks = Math.max(peakChunks, (await readdir(workspace, { recursive: true }))
          .filter((entry) => entry.endsWith('.chunk')).length)
        if (rejectUpload && chunk.path === 'data/e0002/0.chunk') throw new Error('injected upload failure')
        remote.set(chunk.path, await readFile(localPath))
      },
      async verify(_backupId, chunk) {
        const stored = remote.get(chunk.path)
        return stored !== undefined && String(stored.byteLength) === chunk.cipherBytes &&
          createHash('sha256').update(stored).digest('hex') === chunk.sha256
      },
    }

    await expect(createBackup({ ...options(), chunkStorage })).rejects.toThrow('BACKUP_CHUNK_UPLOAD_FAILED')
    const partial = (await readdir(output)).find((entry) => entry.endsWith('.partial'))!
    const backupId = partial.slice(1, -8)
    expect((await readdir(join(output, partial), { recursive: true })).filter((entry) => entry.endsWith('.chunk')))
      .toEqual(['data/e0002/0.chunk'])
    expect(remote.size).toBe(3)

    rejectUpload = false
    const result = await createBackup({ ...options(), chunkStorage, resume: backupId })
    expect(peakChunks).toBe(1)
    expect(remote.size).toBe(4)
    for (const [path, contents] of remote) await writeFile(join(result.artifactPath, path), contents, { mode: 0o600 })
    await expect(verifyBackup({ artifact: result.artifactPath, trustedManifestSha256: result.manifestSha256, identities: [escrow] }))
      .resolves.toHaveProperty('manifest.state', 'complete')
  })
  test('refuses a non-quiescent resume before replacing the durable partial plan', async () => {
    await expect(createBackup({ ...options(), source: source({ fail: 'e0002' }), quiesced: true })).rejects.toThrow()
    const partial = (await readdir(join(root, 'out'))).find((value) => value.endsWith('.partial'))!
    const before = await readFile(join(root, 'out', partial, 'journal.jsonl'))
    await expect(createBackup({ ...options(), source: source({ xmax: '200000000000' }), quiesced: true, resume: partial.slice(1,-8) })).rejects.toThrow('QUIESCENCE')
    expect(await readFile(join(root,'out',partial,'journal.jsonl'))).toEqual(before)
  })
  test('resuming against a different database cannot mix completed chunks or mutate the journal', async () => {
    await expect(createBackup({ ...options(), source: source({ fail: 'e0002' }) })).rejects.toThrow()
    const partial = (await readdir(join(root, 'out'))).find((value) => value.endsWith('.partial'))!
    const path = join(root, 'out', partial, 'journal.jsonl')
    const before = await readFile(path)
    await expect(createBackup({ ...options(), source: source({ identity: { ...identity, databaseOid: '999' } }), resume: partial.slice(1,-8) })).rejects.toThrow('RESUME_DATABASE_MISMATCH')
    expect(await readFile(path)).toEqual(before)
  })
  test('a crash after sealing finalizes on resume without opening the source or requiring the recipient private key', async () => {
    await expect(createBackup({ ...options(), publishDirectory: async () => { throw new Error('injected publication crash') } })).rejects.toThrow('BACKUP_CREATE_FAILED')
    const partial = (await readdir(join(root, 'out'))).find((value) => value.endsWith('.partial'))!
    const opened = jest.fn().mockRejectedValue(new Error('source must not open'))
    const result = await createBackup({ ...options(), source: { open: opened, close: async () => {} }, resume: partial.slice(1,-8) })
    expect(opened).not.toHaveBeenCalled()
    await expect(verifyBackup({ artifact: result.artifactPath, trustedManifestSha256: result.manifestSha256, identities: [escrow] })).resolves.toHaveProperty('manifest.state','complete')
  })
  test('cross-host key recovery requires an independently trusted partial-state digest', async () => {
    await expect(createBackup({ ...options(), source: source({ fail:'e0002' }) })).rejects.toThrow()
    const partial=(await readdir(join(root,'out'))).find((value)=>value.endsWith('.partial'))!
    const backupId=partial.slice(1,-8)
    await unlink(join(root,'workspace',`${backupId}.identity`))
    await expect(createBackup({...options(),resume:backupId,identities:[escrow]})).rejects.toThrow('TRUSTED_PARTIAL_DIGEST_REQUIRED')
    const trustedPartialSha256=await partialBackupDigest(join(root,'out',partial))
    const result=await createBackup({...options(),resume:backupId,identities:[escrow],trustedPartialSha256})
    await expect(verifyBackup({artifact:result.artifactPath,trustedManifestSha256:result.manifestSha256,identities:[escrow]})).resolves.toHaveProperty('manifest.state','complete')
  })
  test('plaintext mode cannot bypass confirmation or deployment encryption policy', async () => {
    await expect(createBackup({ ...options(), noEncryption: true })).rejects.toThrow('UNENCRYPTED_REFUSED')
    await expect(createBackup({ ...options(), noEncryption: true, confirmUnencrypted: true, requireEncryption: true })).rejects.toThrow('UNENCRYPTED_REFUSED')
  })
  test('journal drops only a torn tail and rejects middle edits', async () => {
    const path=join(root,'journal'); const recipient=await identityToRecipient(primary)
    const first=new Journal(path,recipient,primary); await first.append({value:'private1'}); await first.append({value:'private2'})
    const data=await readFile(path,'utf8'); expect(data).not.toContain('private1')
    await writeFile(path,data+'{"incomplete":', {mode:0o600})
    expect(await new Journal(path,recipient,primary).read()).toEqual([{value:'private1'},{value:'private2'}])
    await writeFile(path,data.replace('"sequence":0','"sequence":9'))
    await expect(new Journal(path,recipient,primary).read()).rejects.toThrow('JOURNAL_INTEGRITY')
  })
  test('an output-volume attacker cannot reorder encrypted events by recomputing the public hash chain', async () => {
    const path = join(root,'reordered-journal'); const recipient=await identityToRecipient(primary)
    const writer=new Journal(path,recipient,primary);await writer.append({kind:'chunk'});await writer.append({kind:'entity-complete'})
    const lines=(await readFile(path,'utf8')).trim().split('\n').map((line)=>JSON.parse(line) as {sequence:number;previous:string;payload:string;hash:string})
    const original=lines[0].payload;lines[0].payload=lines[1].payload;lines[1].payload=original
    let previous='0'.repeat(64)
    for(const line of lines){line.previous=previous;line.hash=createHash('sha256').update(JSON.stringify({sequence:line.sequence,previous:line.previous,payload:line.payload})).digest('hex');previous=line.hash}
    await writeFile(path,lines.map((line)=>JSON.stringify(line)).join('\n')+'\n')
    await expect(new Journal(path,recipient,primary).read()).rejects.toThrow('AUTHENTICATED_POSITION')
  })
  test('concurrent chunk streams share one ciphertext output budget', async () => {
    const first=await createBackup(options())
    const reference=await verifyBackup({artifact:first.artifactPath,trustedManifestSha256:first.manifestSha256,identities:[escrow]})
    const schemaBytes=reference.index.chunks.filter((chunk)=>chunk.section).reduce((sum,chunk)=>sum+Number(chunk.cipherBytes),0)
    const dataBytes=Math.max(...reference.index.chunks.filter((chunk)=>chunk.entityKey).map((chunk)=>Number(chunk.cipherBytes)))
    const cap=schemaBytes+dataBytes
    await expect(createBackup({...options(),output:join(root,'limited-out'),workspace:join(root,'limited-workspace'),jobs:2,maxOutputBytes:cap})).rejects.toThrow('OUTPUT_LIMIT')
    const partial=(await readdir(join(root,'limited-out'))).find((value)=>value.endsWith('.partial'))!
    const directories=[join(root,'limited-out',partial,'schema'),join(root,'limited-out',partial,'data/e0001'),join(root,'limited-out',partial,'data/e0002')]
    let actual=0
    for(const directory of directories)for(const file of await readdir(directory).catch(()=>[]))if(file.endsWith('.chunk'))actual+=(await readFile(join(directory,file))).byteLength
    expect(actual).toBeLessThanOrEqual(cap)
  })
  test('exercise validates the restored canary with separately supplied historical keys and refuses wrong custody', async () => {
    const result=await createBackup(options())
    const key=randomBytes(32).toString('base64')
    const canary='synthetic-offline-escrow-canary'
    const envelope=encryptWithAesGcm(canary,key).value
    const checksFile=join(root,'checks.json'),canaryKeysFile=join(root,'keys.json')
    await writeFile(checksFile,JSON.stringify([{type:'migration-fingerprint'},{type:'row-count',entityKey:'e0001',minimum:'2',maximum:'2'},{type:'encrypted-canary',entityKey:'e0001',field:'secret',key:{id:'1'},keyHandle:'offline',expectedSha256:createHash('sha256').update(canary).digest('hex')}]),{mode:0o600})
    await writeFile(canaryKeysFile,JSON.stringify({offline:key}),{mode:0o600})
    const drain=async(stream:AsyncIterable<Uint8Array>)=>{for await(const value of stream){void value}}
    const target=():RestoreTarget=>({
      async identity(){return {...identity,clusterIncarnation:'target-cluster',databaseOid:'200'}},async challenge(){return 'CONFIRM'},async initialize(){},async hasStep(){return false},
      async schema(_section,stream){await drain(stream)},async chunk(_entity,stream){await drain(stream)},async sequences(){},async foreignKeys(){},async countRows(){return '2'},async finish(){},async close(){},async migrationFingerprint(){return catalogDigest},async readCanary(){return envelope},
    })
    const shared={schemaInspector:fixtureSchemaInspector,artifact:result.artifactPath,trustedManifestSha256:result.manifestSha256,identities:[escrow],workspace:join(root,'recover'),confirmation:'CONFIRM',checksFile,canaryKeysFile}
    const recovered=await exerciseBackup({...shared,target:target()})
    const report=JSON.parse(await readFile(recovered.reportPath,'utf8'))
    expect(report).toMatchObject({quarantined:true,promotionReady:false,keyRecovery:{status:'passed',testedCanaries:1},externalAssets:{status:'not-tested'},foreignKeys:{status:'passed',checked:0}})
    expect(report.entities).toEqual(expect.arrayContaining([expect.objectContaining({entityKey:'e0001',expectedRows:'2',loadedRows:'2'})]))
    expect(report.checks).toEqual(expect.arrayContaining([expect.objectContaining({type:'encrypted-canary',status:'passed'})]))
    await writeFile(canaryKeysFile,JSON.stringify({offline:randomBytes(32).toString('base64')}))
    await expect(exerciseBackup({...shared,target:target()})).rejects.toThrow('BACKUP_CANARY_FAILED')
    const absent={...target(),initialize:jest.fn(async()=>{})}
    await expect(exerciseBackup({...shared,target:absent,canaryKeysFile:undefined})).rejects.toThrow('CANARY_CUSTODY_REQUIRED')
    expect(absent.initialize).not.toHaveBeenCalled()
  })
  test('restore and exercise hand the verified manifest to the recovery hook and record its KMS custody evidence in the report', async () => {
    const result=await createBackup(options())
    const checksFile=join(root,'custody-checks.json')
    await writeFile(checksFile,JSON.stringify([{type:'migration-fingerprint'}]),{mode:0o600})
    const drain=async(stream:AsyncIterable<Uint8Array>)=>{for await(const value of stream){void value}}
    const target=():RestoreTarget=>({
      async identity(){return {...identity,clusterIncarnation:'target-cluster',databaseOid:'200'}},async challenge(){return 'CONFIRM'},async initialize(){},async hasStep(){return false},
      async schema(_section,stream){await drain(stream)},async chunk(_entity,stream){await drain(stream)},async sequences(){},async foreignKeys(){},async countRows(){return '2'},async finish(){},async close(){},async migrationFingerprint(){return catalogDigest},
    })
    const custody={status:'passed' as const,verifiedScopes:3,verifiedEnvelopes:4}
    const seenBackupIds:string[]=[]
    const hook=jest.fn(async(_target:RestoreTarget,context:{manifest:{backupId:string}})=>{seenBackupIds.push(context.manifest.backupId);return {kmsCustody:custody}})
    const common={schemaInspector:fixtureSchemaInspector,artifact:result.artifactPath,trustedManifestSha256:result.manifestSha256,identities:[escrow],confirmation:'CONFIRM',afterDataVerified:hook}
    const restored=await restoreBackup({...common,workspace:join(root,'custody-restore'),target:target()})
    expect(JSON.parse(await readFile(restored.reportPath,'utf8'))).toMatchObject({quarantined:true,promotionReady:false,kmsCustody:custody})
    const exercised=await exerciseBackup({...common,workspace:join(root,'custody-exercise'),target:target(),checksFile})
    expect(JSON.parse(await readFile(exercised.reportPath,'utf8'))).toMatchObject({kmsCustody:custody,checks:[expect.objectContaining({type:'migration-fingerprint',status:'passed'})]})
    expect(seenBackupIds).toEqual([result.backupId,result.backupId])
    const plain=await restoreBackup({...common,afterDataVerified:undefined,workspace:join(root,'custody-plain'),target:target()})
    expect(JSON.parse(await readFile(plain.reportPath,'utf8'))).not.toHaveProperty('kmsCustody')
  })
  test('bound resume skips loaded artifact chunks and reports exact cumulative restored progress',async()=>{
    const result=await createBackup(options())
    await unlink(join(result.artifactPath,'data/e0001/0.chunk'))
    const events:import('../lib/engine/types').ProgressEvent[]=[]
    const drain=async(stream:AsyncIterable<Uint8Array>)=>{for await(const value of stream){void value}}
    const inspected=jest.fn(async()=>true),loaded=jest.fn(async()=>{})
    const target:RestoreTarget={
      async identity(){return {...identity,databaseOid:'200'}},async challenge(){return 'CONFIRM'},inspectResume:inspected,
      async initialize(){},async hasStep(step){return step==='chunk:e0001:0'||step.startsWith('schema:')},
      async schema(){throw new Error('already-loaded schema')},async chunk(_entity,stream){await drain(stream);await loaded()},async sequences(){},async foreignKeys(){},
      async countRows(){return '2'},async finish(){},async close(){},async reportState(){return {startedAt:'2026-11-12T00:00:00.000Z',resumeCount:1}},
    }
    target.preflightWorkers=jest.fn(async()=>{throw new BackupError('BACKUP_CONNECTION_BUDGET',3)})
    await expect(restoreBackup({schemaInspector:fixtureSchemaInspector,artifact:result.artifactPath,trustedManifestSha256:result.manifestSha256,identities:[escrow],workspace:join(root,'resume'),confirmation:'CONFIRM',resume:'11111111-1111-4111-8111-111111111111',target})).rejects.toThrow('BACKUP_CONNECTION_BUDGET')
    expect(inspected).not.toHaveBeenCalled()
    delete target.preflightWorkers
    const restored=await restoreBackup({schemaInspector:fixtureSchemaInspector,artifact:result.artifactPath,trustedManifestSha256:result.manifestSha256,identities:[escrow],workspace:join(root,'resume'),confirmation:'CONFIRM',resume:'11111111-1111-4111-8111-111111111111',target,progress:event=>events.push(event)})
    expect(inspected).toHaveBeenCalledTimes(1);expect(loaded).toHaveBeenCalledTimes(1)
    const report=JSON.parse(await readFile(restored.reportPath,'utf8'))
    expect(report.resumeCount).toBe(1)
    expect(report.entities[0]).toMatchObject({expectedRows:'2',loadedRows:'2',rowsLoadedThisAttempt:'0',resumedChunks:1})
    expect(events.at(-1)).toMatchObject({type:'run.finished',rowsDone:'4',rowsTotal:'4'})
  })
  test('a failed restore worker stops peers after their in-flight chunk and joins before returning',async()=>{
    const fixture=source(),open=fixture.open.bind(fixture)
    fixture.open=async()=>{const snapshot=await open(),chunks=snapshot.chunks.bind(snapshot);snapshot.chunks=async function*(entity,settings){for await(const chunk of chunks(entity,settings)){yield chunk;yield {...chunk,sequence:1,stream:(async function*(){yield Buffer.from('second chunk')})()}}};return snapshot}
    const backup=await createBackup({...options(),source:fixture})
    let started!:()=>void;const peerStarted=new Promise<void>(resolve=>{started=resolve}),closed=jest.fn(async()=>{}),peerChunks=jest.fn(),foreignKeys=jest.fn(async()=>{})
    const drain=async(stream:AsyncIterable<Uint8Array>)=>{for await(const bytes of stream){void bytes}}
    const target:RestoreTarget={async identity(){return {...identity,databaseOid:'200'}},async challenge(){return 'CONFIRM'},async initialize(){},async hasStep(){return false},async schema(_section,stream){await drain(stream)},async chunk(){throw new Error('worker required')},async sequences(){},foreignKeys,async countRows(){return '2'},async finish(){},async close(){},async chunkWorkers(){return [
      {async chunk(){await peerStarted;throw new BackupError('BACKUP_TEST_INTEGRITY',4)},close:closed},
      {async chunk(_entity,stream){peerChunks();started();await new Promise(resolve=>setTimeout(resolve,10));await drain(stream)},close:closed},
    ]}}
    await expect(restoreBackup({schemaInspector:fixtureSchemaInspector,artifact:backup.artifactPath,trustedManifestSha256:backup.manifestSha256,identities:[escrow],workspace:join(root,'worker-failure'),confirmation:'CONFIRM',target,jobs:2})).rejects.toThrow('BACKUP_TEST_INTEGRITY')
    expect(peerChunks).toHaveBeenCalledTimes(1);expect(closed).toHaveBeenCalledTimes(2);expect(foreignKeys).not.toHaveBeenCalled()
  })
  test('quiesced keyset resume preserves and authenticates the committed prefix and rebases suffix sequence',async()=>{
    let fail=true;const requests:({after?:string[];retainedRows?:string})[]=[]
    const fixture=source(),open=fixture.open.bind(fixture)
    fixture.open=async()=>{const snapshot=await open();snapshot.entities=[{...entity('e0001'),estimatedRows:'6'}];snapshot.chunks=async function*(row,request){requests.push(request);const start=Number(request.after?.[0]??0);if(start)expect(request.retainedRows).toBe(String(start));for(let tail=start+2,sequence=0;tail<=6;tail+=2,sequence++){yield {sequence,rows:'2',keyFrom:tail===2?undefined:[String(tail-2)],keyTo:[String(tail)],stream:(async function*(){yield Buffer.from(`rows-through-${tail}`)})()};if(fail&&tail===4)throw new Error('durable prefix interruption')}};return snapshot}
    await expect(createBackup({...options(),source:fixture,quiesced:true})).rejects.toThrow()
    const partial=(await readdir(join(root,'out'))).find(name=>name.endsWith('.partial'))!,id=partial.slice(1,-8)
    const prefix=await readFile(join(root,'out',partial,'data/e0001/0.chunk'))
    fail=false
    const result=await createBackup({...options(),source:fixture,quiesced:true,resume:id})
    expect(requests.at(-1)).toMatchObject({after:['4'],retainedRows:'4'})
    expect(await readFile(join(result.artifactPath,'data/e0001/0.chunk'))).toEqual(prefix)
    const artifact=await verifyBackup({artifact:result.artifactPath,trustedManifestSha256:result.manifestSha256,identities:[escrow]})
    expect(artifact.index.chunks.filter(chunk=>chunk.entityKey).map(chunk=>chunk.sequence)).toEqual([0,1,2])
    expect(artifact.index.chunks.filter(chunk=>chunk.entityKey).reduce((sum,chunk)=>sum+Number(chunk.rows),0)).toBe(6)
  })
  test('damaged retained ciphertext refuses resume before a new epoch mutates its authenticated journal',async()=>{
    await expect(createBackup({...options(),source:source({fail:'e0002'})})).rejects.toThrow()
    const partial=(await readdir(join(root,'out'))).find(name=>name.endsWith('.partial'))!,directory=join(root,'out',partial)
    const journal=await readFile(join(directory,'journal.jsonl'))
    await writeFile(join(directory,'data/e0001/0.chunk'),Buffer.from('corrupted ciphertext'))
    const reopened=jest.fn(async()=>{throw new Error('must not reopen source')})
    await expect(createBackup({...options(),source:{open:reopened,async close(){}},resume:partial.slice(1,-8)})).rejects.toThrow('RETAINED_CHUNK_INTEGRITY')
    expect(reopened).not.toHaveBeenCalled();expect(await readFile(join(directory,'journal.jsonl'))).toEqual(journal)
  })
  test('postmaster lifetime changes refuse quiesced prefix proof without weakening physical source collision checks',()=>{
    const old={...identity,clusterIncarnation:'123456:1:primary'},current={...identity,clusterIncarnation:'123456:1:primary:1760000000000000'}
    expect(samePhysicalDatabase(old,current)).toBe(true)
    expect(samePhysicalDatabase(current,{...current,clusterIncarnation:'123456:2:recovery:1761000000000000'})).toBe(true)
    expect(samePhysicalDatabase(current,{...current,databaseOid:'200'})).toBe(false)
    expect(classifyBoundary({identity:current,evidence},{identity:{...current,clusterIncarnation:'123456:1:primary:1761000000000000'},evidence},'quiesced')).toBe('multi-snapshot')
  })
  test('public partial counts hide names and identity status is strictly read-only even with a torn tail',async()=>{
    await expect(createBackup({...options(),source:source({fail:'e0002'})})).rejects.toThrow()
    const partial=(await readdir(join(root,'out'))).find(name=>name.endsWith('.partial'))!,directory=join(root,'out',partial),id=partial.slice(1,-8)
    const observed=await getBackupStatus(directory)
    expect(observed).toMatchObject({entitiesDone:1,entitiesTotal:2,consistency:'single-snapshot',summaryAdvisory:true})
    expect(observed).not.toHaveProperty('entities');expect(JSON.stringify(observed)).not.toContain('protected entity')
    const journal=join(directory,'journal.jsonl'),original=await readFile(journal),torn=Buffer.concat([original,Buffer.from('{torn checkpoint')])
    await writeFile(journal,torn);const before=await (await import('node:fs/promises')).stat(journal)
    const decoded=await getBackupStatus(directory,{identities:[escrow]})
    expect(decoded).toMatchObject({entitiesDone:1,entitiesTotal:2,metadataSource:'decrypted-journal'})
    expect(decoded).toHaveProperty('entities',expect.arrayContaining([expect.objectContaining({entityKey:'e0001',label:'protected entity',done:true})]))
    await trustedPartialStatus(directory,join(root,'workspace'),id)
    expect(await readFile(journal)).toEqual(torn)
    expect((await (await import('node:fs/promises')).stat(journal)).mtimeMs).toBe(before.mtimeMs)
    expect((await getBackupStatus(directory)).resumeCommand).toContain(id)
  })
  test('complete status exposes public aggregate counts and names only when decrypted',async()=>{
    const result=await createBackup(options())
    expect(await getBackupStatus(result.artifactPath)).toMatchObject({entitiesDone:2,entitiesTotal:2,chunkCount:4,summaryAdvisory:true})
    expect(await getBackupStatus(result.artifactPath)).not.toHaveProperty('entities')
    expect(await getBackupStatus(result.artifactPath,{identities:[escrow]})).toHaveProperty('entities',expect.arrayContaining([expect.objectContaining({label:'protected entity'})]))
  })
  test('resume inherits its authenticated chunk target and recipient policy when omitted',async()=>{
    await expect(createBackup({...options(),chunkSizeBytes:8*1024*1024,source:source({fail:'e0002'})})).rejects.toThrow()
    const partial=(await readdir(join(root,'out'))).find(name=>name.endsWith('.partial'))!,fixture=source(),open=fixture.open.bind(fixture),sizes:number[]=[]
    fixture.open=async()=>{const snapshot=await open(),chunks=snapshot.chunks.bind(snapshot);snapshot.chunks=async function*(entity,request){sizes.push(request.chunkSizeBytes);yield*chunks(entity,request)};return snapshot}
    const result=await createBackup({...options(),source:fixture,recipients:[],resume:partial.slice(1,-8)})
    expect(sizes).toEqual([8*1024*1024])
    await expect(verifyBackup({artifact:result.artifactPath,trustedManifestSha256:result.manifestSha256,identities:[escrow]})).resolves.toHaveProperty('index.consistency','quiesced')
  })
  test('trusted partial export hashes the authenticated snapshot rather than a later path replacement',async()=>{
    await expect(createBackup({...options(),source:source({fail:'e0002'})})).rejects.toThrow()
    const partial=(await readdir(join(root,'out'))).find(name=>name.endsWith('.partial'))!,directory=join(root,'out',partial),id=partial.slice(1,-8)
    const original=await partialBackupDigest(directory),entries=Journal.prototype.entries
    const swapped=jest.spyOn(Journal.prototype,'entries').mockImplementation(async function*(this:Journal,settings){yield*entries.call(this,settings);await writeFile(join(directory,'prepare.age'),Buffer.from('replaced after authenticated snapshot'))})
    try{
      const captured=await trustedPartialStatus(directory,join(root,'workspace'),id)
      expect(captured.partialStateSha256).toBe(original)
      expect(captured.partialStateSha256).not.toBe(await partialBackupDigest(directory))
    }finally{swapped.mockRestore()}
  })
  test('the artifact codec preserves signed descending sequence values',async()=>{
    const fixture=source(),open=fixture.open.bind(fixture)
    fixture.open=async()=>({...await open(),async sequences(){return [{schema:'public',name:'descending_counter',value:'-11',isCalled:true,maxValue:'-11'}]}})
    const result=await createBackup({...options(),source:fixture})
    const artifact=await verifyBackup({artifact:result.artifactPath,trustedManifestSha256:result.manifestSha256,identities:[escrow]})
    expect(artifact.index.sequences[0]).toMatchObject({value:'-11',maxValue:'-11',isCalled:true})
  })
  test('a bounded worker connection retry reuses the held snapshot and restarts that entity exactly once', async () => {
    const fixture=source();const open=fixture.open.bind(fixture);let attempts=0
    fixture.open=jest.fn(async()=>{
      const snapshot=await open();const chunks=snapshot.chunks.bind(snapshot)
      snapshot.chunks=async function*(entity,request){
        if(entity.key==='e0001'&&attempts++===0){yield*chunks(entity,request);throw new BackupError('BACKUP_COPY_READ_FAILED',5,true)}
        yield*chunks(entity,request)
      }
      return snapshot
    })
    const result=await createBackup({...options(),source:fixture})
    const verified=await verifyBackup({artifact:result.artifactPath,trustedManifestSha256:result.manifestSha256,identities:[escrow]})
    expect(fixture.open).toHaveBeenCalledTimes(1)
    expect(verified.index.epochs).toBe(1);expect(verified.index.consistency).toBe('single-snapshot')
    expect(verified.index.chunks.filter((chunk)=>chunk.entityKey==='e0001')).toHaveLength(1)
  })
  test('equal horizon with in-flight transactions is never proof of quiescence', () => {
    expect(classifyBoundary({identity,evidence:{...evidence,xipList:['99']}},{identity,evidence},'single-snapshot')).toBe('multi-snapshot')
    expect(classifyBoundary({identity,evidence},{identity,evidence},'multi-snapshot')).toBe('multi-snapshot')
  })
})
