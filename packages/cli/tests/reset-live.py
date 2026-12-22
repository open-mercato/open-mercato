import argparse
import hashlib
import json
import os
import pathlib
import pty
import select
import signal
import subprocess
import tempfile
import time
import uuid


parser = argparse.ArgumentParser(description='Disposable PostgreSQL/Redis source-CLI reset QA; no developer services are used.')
parser.add_argument('--round', type=int, choices=[1, 2, 3], required=True)
parser.add_argument('--node', required=True)
parser.add_argument('--tsconfig', required=True)
parser.add_argument('--evidence', required=True)
args = parser.parse_args()
root = pathlib.Path(__file__).resolve().parents[3]
evidence = pathlib.Path(args.evidence).resolve()
evidence.mkdir(parents=True, exist_ok=True)
owner = 'reset-live-' + uuid.uuid4().hex
containers = []
results = []
cleanup = []
command = [args.node, str(root / 'node_modules/tsx/dist/cli.mjs'), '--tsconfig', str(pathlib.Path(args.tsconfig).resolve()), str(root / 'packages/cli/src/bin.ts')]


def checked(command_args, **options):
    result = subprocess.run(command_args, capture_output=True, text=True, timeout=30, **options)
    if result.returncode:
        raise RuntimeError(result.stderr)
    return result.stdout.strip()


def start_service(image, port, environment):
    container = checked(['docker', 'run', '-d', '--label', 'cezar.reset-owner=' + owner, '-p', '127.0.0.1::' + port, *environment, image])
    containers.append(container)
    details = json.loads(checked(['docker', 'inspect', container]))[0]
    assert details['Config']['Labels']['cezar.reset-owner'] == owner
    assert not details['HostConfig']['Binds']
    for mount in details['Mounts']:
        assert mount['Type'] == 'volume'
    return container, details['NetworkSettings']['Ports'][port][0]['HostPort']


def run_case(name, action):
    try:
        action()
        results.append({'name': name, 'result': 'PASS'})
        print('PASS', name, flush=True)
    except Exception as error:
        results.append({'name': name, 'result': 'FAIL', 'error': str(error)})
        print('FAIL', name, str(error), flush=True)


try:
    postgres, pg_port = start_service('postgres:16-alpine', '5432/tcp', ['-e', 'POSTGRES_USER=reset_probe', '-e', 'POSTGRES_DB=reset_probe', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust'])
    redis, redis_port = start_service('redis:7-alpine', '6379/tcp', [])
    deadline = time.monotonic() + 30
    while True:
        ready = subprocess.run(['docker', 'exec', postgres, 'pg_isready', '-U', 'reset_probe'], capture_output=True, timeout=5)
        if ready.returncode == 0:
            break
        assert time.monotonic() < deadline, 'PostgreSQL readiness timeout'
        time.sleep(0.2)

    with tempfile.TemporaryDirectory(prefix=owner + '-') as directory:
        app = pathlib.Path(directory)
        (app / 'src').mkdir()
        (app / 'src/modules.ts').write_text('export const enabledModules = []\n')
        (app / 'package.json').write_text('{"name":"disposable-reset-probe","private":true,"type":"module"}\n')
        (app / '.env').write_text('TENANT_DATA_ENCRYPTION=off\nOM_SEARCH_ENABLED=false\nDISPOSABLE_RESET_PROBE=true\n')
        environment = {
            'PATH': str(pathlib.Path(args.node).parent) + ':/usr/bin:/bin',
            'HOME': directory,
            'NODE_ENV': 'development',
            'LC_ALL': 'en',
            'DATABASE_URL': f'postgres://reset_probe@127.0.0.1:{pg_port}/reset_probe?options=-csearch_path%3Dreset_fixture',
            'REDIS_URL': f'redis://127.0.0.1:{redis_port}/3',
            'QUEUE_STRATEGY': 'local',
            'CACHE_STRATEGY': 'memory',
            'TENANT_DATA_ENCRYPTION': 'off',
            'OM_SEARCH_ENABLED': 'false',
            'OM_INIT_SUPERADMIN_PASSWORD': uuid.uuid4().hex + 'Aa1!',
            'DOTENV_CONFIG_QUIET': '1',
            'TELEMETRY_BACKEND': '',
        }
        resolver_probe = app / 'assert-resolver.ts'
        resolver_probe.write_text(
            'import { createResolver } from ' + json.dumps(str(root / 'packages/cli/src/lib/resolver.ts')) + '\n'
            + 'const resolver = createResolver()\n'
            + 'if (resolver.isMonorepo() || resolver.getAppDir() !== process.cwd() || resolver.loadEnabledModules().length !== 0) throw new Error("Disposable app resolver escaped its fixture")\n'
        )
        checked(command[:-1] + [str(resolver_probe)], cwd=app, env=environment)

        def sql(statement):
            return checked(['docker', 'exec', postgres, 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-U', 'reset_probe', '-d', 'reset_probe', '-c', statement])

        def redis_cli(database, *parameters):
            return checked(['docker', 'exec', redis, 'redis-cli', '-n', str(database), *parameters])

        def fixture():
            assert sql('SELECT current_database(),current_user') == 'reset_probe|reset_probe'
            sql('CREATE SCHEMA IF NOT EXISTS reset_fixture; CREATE SCHEMA IF NOT EXISTS sibling_fixture; CREATE TABLE IF NOT EXISTS reset_fixture.canary (id int); CREATE TABLE IF NOT EXISTS sibling_fixture.canary (id int); CREATE TABLE IF NOT EXISTS sibling_fixture.owner (marker text); TRUNCATE sibling_fixture.owner;')
            sql("INSERT INTO sibling_fixture.owner VALUES ('" + owner + "')")
            redis_cli(0, 'SET', 'sibling:keep', owner)
            redis_cli(3, 'SET', 'fixture:cache:remove', owner)
            redis_cli(3, 'SET', 'fixture:preview:keep', owner)
            redis_cli(3, 'SET', 'sibling:keep', owner)

        def canary_exists():
            return sql("SELECT to_regclass('reset_fixture.canary') IS NOT NULL") == 't'

        def assert_sibling():
            assert sql("SELECT to_regclass('sibling_fixture.canary') IS NOT NULL") == 't'
            assert sql('SELECT marker FROM sibling_fixture.owner') == owner

        def invoke(name, parameters, extra=None, terminal=None):
            env = {**environment, **(extra or {})}
            digest = hashlib.sha256((app / '.env').read_bytes()).hexdigest()
            full_command = command + parameters
            if terminal is None:
                process = subprocess.Popen(full_command, cwd=app, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True)
                try:
                    stdout, _ = process.communicate('', timeout=40)
                    status, output = process.returncode, stdout
                finally:
                    if process.poll() is None:
                        os.killpg(process.pid, signal.SIGKILL)
                        process.wait(timeout=5)
            else:
                master, slave = pty.openpty()
                process = subprocess.Popen(full_command, cwd=app, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
                os.close(slave)
                data = b''
                sent = False
                deadline = time.monotonic() + 40
                try:
                    while time.monotonic() < deadline:
                        if select.select([master], [], [], 0.1)[0]:
                            try:
                                chunk = os.read(master, 65536)
                            except OSError:
                                break
                            if not chunk:
                                break
                            data += chunk
                        if not sent and b'Type the database name' in data:
                            os.write(master, terminal)
                            sent = True
                        if process.poll() is not None:
                            break
                    if process.poll() is None:
                        os.killpg(process.pid, signal.SIGTERM)
                    status = process.wait(timeout=5)
                    output = data.decode(errors='replace')
                    assert sent, 'Expected terminal confirmation prompt'
                finally:
                    if process.poll() is None:
                        os.killpg(process.pid, signal.SIGKILL)
                        process.wait(timeout=5)
                    os.close(master)
            assert hashlib.sha256((app / '.env').read_bytes()).hexdigest() == digest
            assert env['OM_INIT_SUPERADMIN_PASSWORD'] not in output
            (evidence / f'round{args.round}-{name}.log').write_text('Command: ' + ' '.join(full_command) + '\nExit: ' + str(status) + '\n' + output)
            return status, output

        def refused(name, terminal=None, parameters=None, extra=None, expected=1):
            fixture()
            status, output = invoke(name, parameters or ['init', '--reinstall'], extra, terminal)
            assert status == expected, (status, output)
            assert canary_exists()
            assert_sibling()
            assert redis_cli(3, 'GET', 'fixture:cache:remove') == owner

        def approved(name, parameters=None, extra=None, terminal=None):
            fixture()
            status, output = invoke(name, parameters or ['init', '--reinstall', '--yes'], extra, terminal)
            assert 'Database cleared. Proceeding with fresh initialization' in output, (status, output)
            assert not canary_exists()
            assert_sibling()
            return status, output

        if args.round == 1:
            def legacy():
                status, output = approved('legacy', ['init', '--reinstall'])
                assert 'earliest removal: 0.13.0' in output
                assert output.index('Database reset target:') < output.index('Deprecated:') < output.index('Dropped 1 tables.')
                assert redis_cli(3, 'DBSIZE') == '0'
                assert redis_cli(0, 'GET', 'sibling:keep') == owner
            run_case('legacy-warning-selected-db', legacy)
            for name, response in [('wrong-name', b'other\n'), ('trailing-space', b'reset_probe \n'), ('eof', b'\x04'), ('ctrl-c', b'\x03')]:
                run_case(name, lambda name=name, response=response: refused(name, terminal=response))
            run_case('terminal-exact', lambda: approved('terminal-exact', ['init', '--reinstall'], terminal=b'reset_probe\n'))
            def explicit():
                status, output = approved('explicit-yes')
                assert 'earliest removal: 0.13.0' not in output
                assert redis_cli(0, 'GET', 'sibling:keep') == owner
            run_case('explicit-yes', explicit)
        elif args.round == 2:
            def prefix():
                approved('prefix', extra={'REDIS_KEY_PREFIX': 'fixture'})
                assert redis_cli(3, 'GET', 'fixture:cache:remove') == ''
                assert redis_cli(3, 'GET', 'fixture:preview:keep') == owner
                assert redis_cli(3, 'GET', 'sibling:keep') == owner
                assert redis_cli(0, 'GET', 'sibling:keep') == owner
            run_case('subsystem-prefix-isolation', prefix)
            for target, prefix_value in [('/99', ''), ('/99', 'fixture'), ('/3junk', '')]:
                def invalid(target=target, prefix_value=prefix_value):
                    name = 'invalid-' + target[1:] + (prefix_value or 'none')
                    status, output = approved(name, extra={'REDIS_URL': f'redis://127.0.0.1:{redis_port}' + target, 'REDIS_KEY_PREFIX': prefix_value})
                    assert 'Redis flush skipped' in output
                    assert redis_cli(3, 'GET', 'fixture:cache:remove') == owner
                    assert redis_cli(0, 'GET', 'sibling:keep') == owner
                run_case('rejected-redis-' + target + prefix_value, invalid)
            for parameters in [['init', '--reinstall'], ['init', '--reinstall', '--yes']]:
                name = 'encryption-' + ('yes' if '--yes' in parameters else 'legacy')
                run_case(name, lambda name=name, parameters=parameters: refused(name, parameters=parameters, extra={'TENANT_DATA_ENCRYPTION': 'on'}, expected=78))
            run_case('greenfield-refusal', lambda: refused('greenfield-refusal', parameters=['db', 'greenfield']))
        else:
            for locale in ['pl', 'de', 'es', 'ko']:
                def localized(locale=locale):
                    status, output = approved('locale-' + locale, ['init', '--reinstall'], {'LC_ALL': locale})
                    assert '0.13.0' in output
                    assert 'Deprecated:' not in output
                    assert redis_cli(0, 'GET', 'sibling:keep') == owner
                run_case('legacy-locale-' + locale, localized)
            def default_database():
                approved('default-db', extra={'REDIS_URL': f'redis://127.0.0.1:{redis_port}'})
                assert redis_cli(0, 'DBSIZE') == '0'
                assert redis_cli(3, 'GET', 'fixture:cache:remove') == owner
            run_case('default-redis-db', default_database)
            for flag in ['--yes', '-y']:
                def greenfield(flag=flag):
                    fixture()
                    status, output = invoke('greenfield-' + flag.lstrip('-'), ['db', 'greenfield', flag])
                    assert status == 0, (status, output)
                    assert not canary_exists()
                    assert_sibling()
                run_case('greenfield-' + flag, greenfield)
finally:
    for container in reversed(containers):
        details = json.loads(checked(['docker', 'inspect', container]))[0]
        assert details['Config']['Labels']['cezar.reset-owner'] == owner
        mounts = [mount['Name'] for mount in details['Mounts'] if mount['Type'] == 'volume']
        checked(['docker', 'rm', '-fv', container])
        assert subprocess.run(['docker', 'inspect', container], capture_output=True, timeout=5).returncode != 0
        for mount in mounts:
            assert subprocess.run(['docker', 'volume', 'inspect', mount], capture_output=True, timeout=5).returncode != 0
        cleanup.append({'container': container, 'volumes': mounts, 'removed': True})
    report = {'round': args.round, 'head': checked(['git', '-C', str(root), 'rev-parse', 'HEAD']), 'results': results, 'cleanup': cleanup, 'scope': 'Actual source CLI, PostgreSQL16/Redis7, real PTY. Empty-module standalone fixture; reset segment is asserted independently; subsequent full application initialization is not claimed.'}
    (evidence / f'round{args.round}-results.json').write_text(json.dumps(report, indent=2) + '\n')

raise SystemExit(1 if not results or any(result['result'] != 'PASS' for result in results) else 0)
