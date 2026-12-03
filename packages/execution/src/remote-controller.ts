// The same POSIX controller is used on operator-owned SSH/WSL hosts and in cloud sandboxes.
export const remoteController = String.raw`
import base64, contextlib, ctypes, datetime, fcntl, hashlib, io, json, os
import resource, secrets, selectors, shutil, signal, stat, subprocess, sys, tarfile, time

FILE_LIMIT = 256 * 1024
ARCHIVE_LIMIT = 48 * 1024 * 1024
EXPORT_LIMIT = 32 * 1024 * 1024
RUN_UID = 48700
NOFOLLOW = os.O_NOFOLLOW | os.O_CLOEXEC

def reject(code):
    raise ValueError(code)

def digest(data):
    return hashlib.sha256(data).hexdigest()

def write_json(path, value):
    temp = path + '.tmp'
    with open(temp, 'w', encoding='utf8') as handle:
        json.dump(value, handle, separators=(',', ':'))
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temp, path)

def read_json(path):
    with open(path, encoding='utf8') as handle:
        return json.load(handle)

def iso():
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00', 'Z')

def validated_path(path):
    if not isinstance(path, str) or not path or len(path.encode('utf8')) > 1024 or '\\' in path:
        reject('REMOTE_PATH_INVALID')
    parts = path.split('/')
    if any(not part or part in ('.', '..') or '\0' in part for part in parts):
        reject('REMOTE_PATH_INVALID')
    return parts

@contextlib.contextmanager
def descend(path, parts):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | NOFOLLOW)
    try:
        for part in parts:
            next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = next_fd
        yield fd
    finally:
        os.close(fd)

def signature(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)

def read_at(directory, name, limit):
    fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | NOFOLLOW, dir_fd=directory)
    with os.fdopen(fd, 'rb') as handle:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            reject('REMOTE_PATH_INVALID')
        if info.st_size > limit:
            reject('REMOTE_FILE_LIMIT')
        data = handle.read(limit + 1)
        if len(data) > limit or signature(info) != signature(os.fstat(fd)):
            reject('REMOTE_FILE_CHANGED')
        return data

def file_entry(path, data):
    return dict(path=path, hash=digest(data), size=len(data), data=base64.b64encode(data).decode('ascii'))

def list_tree(root, cap):
    files = []
    excluded = 0
    ignored = set(cap['skip'])
    with descend(root, []) as root_fd:
        stack = [(os.dup(root_fd), '', 0)]
        try:
            while stack:
                directory, prefix, depth = stack.pop()
                try:
                    for name in os.listdir(directory):
                        path = prefix + name
                        if len(path.encode('utf8', 'surrogateescape')) > 1024 or name.lower() in ignored:
                            excluded += 1
                            continue
                        info = os.stat(name, dir_fd=directory, follow_symlinks=False)
                        if stat.S_ISDIR(info.st_mode) and depth < 32:
                            stack.append((os.open(name, os.O_RDONLY | os.O_DIRECTORY | NOFOLLOW, dir_fd=directory), path + '/', depth + 1))
                        elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= FILE_LIMIT:
                            files.append(dict(path=path, size=info.st_size))
                        else:
                            excluded += 1
                        if len(files) + len(stack) + excluded > cap['limit']:
                            reject('REMOTE_TREE_LIMIT')
                finally:
                    os.close(directory)
        finally:
            for fd, _, _ in stack:
                os.close(fd)
    return dict(files=files, excluded=excluded)

def workspace(root, spool, request):
    action = request['action']
    if os.path.realpath(root) != root or not os.path.isdir(root):
        reject('REMOTE_ROOT_CHANGED')
    if action == 'tree':
        return list_tree(root, request)
    if action == 'read_many':
        result = []
        for path in request['paths']:
            parts = validated_path(path)
            with descend(root, parts[:-1]) as directory:
                result.append(file_entry(path, read_at(directory, parts[-1], FILE_LIMIT)))
        return result
    path = request.get('path')
    parts = validated_path(path) if path else []
    if action == 'list':
        with descend(root, parts) as directory:
            names = sorted(os.listdir(directory))
            if len(names) > 512:
                reject('REMOTE_DIRECTORY_LIMIT')
            entries = []
            for name in names:
                info = os.stat(name, dir_fd=directory, follow_symlinks=False)
                if stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                    entries.append(dict(name=name, kind='file', size=info.st_size))
                elif stat.S_ISDIR(info.st_mode):
                    entries.append(dict(name=name, kind='directory', size=None))
            return dict(path=path, entries=entries)
    with descend(root, parts[:-1]) as directory:
        name = parts[-1]
        if action == 'read':
            return file_entry(path, read_at(directory, name, FILE_LIMIT))
        if action != 'write':
            reject('REMOTE_ACTION_INVALID')
        with open(os.path.join(spool, 'files.lock'), 'a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                previous = read_at(directory, name, FILE_LIMIT)
            except FileNotFoundError:
                previous = None
            data = base64.b64decode(request['data'], validate=True)
            if len(data) > FILE_LIMIT:
                reject('REMOTE_FILE_LIMIT')
            if previous == data:
                return dict(path=path, hash=digest(data), size=len(data))
            if (digest(previous) if previous is not None else None) != request['expectedHash']:
                reject('REMOTE_WRITE_CONFLICT')
            tmp = '.horae-transfer-' + secrets.token_hex(16)
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | NOFOLLOW, 0o600, dir_fd=directory)
            try:
                with os.fdopen(fd, 'wb') as handle:
                    handle.write(data)
                    handle.flush()
                    os.fsync(handle.fileno())
                try:
                    current = read_at(directory, name, FILE_LIMIT)
                except FileNotFoundError:
                    current = None
                if current != previous:
                    reject('REMOTE_WRITE_CONFLICT')
                os.replace(tmp, name, src_dir_fd=directory, dst_dir_fd=directory)
                os.fsync(directory)
            finally:
                with contextlib.suppress(FileNotFoundError):
                    os.unlink(tmp, dir_fd=directory)
            return dict(path=path, hash=digest(data), size=len(data))

def safe_spool(path, native):
    if os.path.realpath(path) != path:
        reject('REMOTE_SPOOL_CHANGED')
    os.makedirs(path, mode=0o700 if native else 0o711, exist_ok=True)
    info = os.stat(path, follow_symlinks=False)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
        reject('REMOTE_SPOOL_CHANGED')

def bwrap(work, cwd, argv):
    command = ['bwrap', '--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--proc', '/proc',
        '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/home', '--setenv', 'PATH', '/usr/local/bin:/usr/bin:/bin',
        '--setenv', 'LANG', 'C.UTF-8', '--setenv', 'HOME', '/work', '--setenv', 'CI', '1']
    for path in ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/ld.so.cache', '/etc/alternatives']:
        if os.path.exists(path):
            command.extend(['--ro-bind', path, path])
    return [*command, '--bind', work, '/work', '--chdir', '/work' + ('/' + cwd if cwd else ''), '--', *argv]

def probe(spool, native):
    if native:
        if os.geteuid() == 0:
            reject('REMOTE_NATIVE_USER_REQUIRED')
        with subprocess.Popen(bwrap(spool, '', ['/bin/true']), stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as proc:
            if proc.wait(timeout=4) != 0:
                reject('REMOTE_SANDBOX_UNAVAILABLE')
    elif os.geteuid() != 0 or not os.path.isdir('/proc/self') or cloud_pids():
        reject('REMOTE_CLOUD_CONTROL_UNAVAILABLE')

def ingest(work, raw, expected):
    if len(raw) > ARCHIVE_LIMIT or digest(raw) != expected:
        reject('REMOTE_ARCHIVE_MISMATCH')
    with tarfile.open(fileobj=io.BytesIO(raw), mode='r:') as archive:
        for member in archive:
            if member.name == '.' and member.isdir():
                continue
            path = os.path.join(work, *validated_path(member.name.rstrip('/')))
            if member.isdir():
                os.makedirs(path, mode=0o755, exist_ok=True)
            elif member.isfile():
                os.makedirs(os.path.dirname(path), mode=0o755, exist_ok=True)
                with open(path, 'xb') as handle:
                    shutil.copyfileobj(archive.extractfile(member), handle)
            else:
                reject('REMOTE_ARCHIVE_MISMATCH')

def cloud_pids():
    pids = []
    for position in os.listdir('/proc'):
        if not position.isdecimal():
            continue
        try:
            with open('/proc/' + position + '/status', encoding='utf8') as handle:
                lines = dict(row.rstrip().split(':', 1) for row in handle if ':' in row)
            if lines['State'].strip()[0] != 'Z' and int(lines['Uid'].split()[0]) == RUN_UID:
                pids.append(int(position))
        except (KeyError, IOError, ValueError):
            continue
    return pids

def low_privilege():
    if ctypes.CDLL(None, use_errno=True).prctl(38, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), 'no_new_privs')
    os.setgroups([])
    os.setgid(RUN_UID)
    os.setuid(RUN_UID)
    resource.setrlimit(resource.RLIMIT_NPROC, (128, 128))

def controller_alive(state):
    pid = state.get('manager')
    try:
        if not pid:
            return False
        with open('/proc/' + str(pid) + '/stat', encoding='utf8') as handle:
            fields = handle.read().rsplit(')', 1)[1].split()
        return fields[0] != 'Z' and fields[19] == state.get('managerTick')
    except (OSError, IndexError):
        return False

def manager(config, control, work):
    state_path = os.path.join(control, 'state.json')
    with open(os.path.join(control, 'run.lock'), 'a') as gate:
        fcntl.flock(gate, fcntl.LOCK_EX)
        state = read_json(state_path)
        if state['phase'] != 'STARTING':
            return
        with open('/proc/self/stat', encoding='utf8') as handle:
            tick = handle.read().rsplit(')', 1)[1].split()[19]
        write_json(state_path, dict(phase='RUNNING', startedAt=iso(), manager=os.getpid(), managerTick=tick))
    started = read_json(state_path)['startedAt']
    capped = dict(stdout=False, stderr=False)
    proc = None
    try:
        command = config['argv']
        rel = config.get('cwd') or ''
        native = config['native']
        if native:
            command = bwrap(work, rel, command)
        home = os.path.join(work, *validated_path(rel)) if rel else work
        process_options = {} if native else dict(preexec_fn=low_privilege)
        broker = config.get('broker')
        env = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'LANG': 'C.UTF-8', 'HOME': work, 'CI': '1'}
        if broker:
            env['HORAE_PROGRAM_JOB_ID'] = broker['jobId']
            if native:
                command[command.index('--'):command.index('--')] = ['--setenv', 'HORAE_PROGRAM_JOB_ID', broker['jobId']]
        proc = subprocess.Popen(command, cwd=home, env=env, stdin=subprocess.PIPE if broker else subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True, **process_options)
        deadline = time.monotonic() + config['timeout'] / 1000
        captured = 0
        with selectors.DefaultSelector() as selector, contextlib.ExitStack() as logs:
            if broker:
                inbox = logs.enter_context(open(os.path.join(control, 'broker.out'), 'wb', buffering=0))
                replies = logs.enter_context(open(os.path.join(control, 'broker.in'), 'rb', buffering=0))
                os.set_blocking(proc.stdin.fileno(), False)
            for stream in capped:
                target = logs.enter_context(open(os.path.join(control, stream), 'wb'))
                selector.register(getattr(proc, stream), selectors.EVENT_READ, (stream, target))
            killed = False
            while selector.get_map() or proc.poll() is None:
                if not killed and (time.monotonic() >= deadline or os.path.exists(os.path.join(control, 'cancel')) or proc.poll() is not None):
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(proc.pid, signal.SIGKILL)
                    if not native:
                        for pid in cloud_pids():
                            with contextlib.suppress(ProcessLookupError):
                                os.kill(pid, signal.SIGKILL)
                    killed = True
                    deadline = time.monotonic() + 1
                if killed and time.monotonic() >= deadline:
                    break
                if not selector.get_map():
                    time.sleep(0.05)
                if broker and not killed:
                    pending = replies.read(16384)
                    if pending:
                        sent = 0
                        try:
                            sent = os.write(proc.stdin.fileno(), pending)
                        except BlockingIOError:
                            pass
                        except BrokenPipeError:
                            sent = len(pending)
                        replies.seek(sent - len(pending), os.SEEK_CUR)
                for selected, _ in selector.select(0.10):
                    stream, target = selected.data
                    chunk = os.read(selected.fd, 65536)
                    if not chunk:
                        selector.unregister(selected.fileobj)
                        continue
                    if broker and stream == 'stdout':
                        if inbox.tell() + len(chunk) > broker['maxBytes']:
                            reject('REMOTE_BROKER_LIMIT')
                        inbox.write(chunk)
                        continue
                    room = max(0, config['output'] - captured)
                    target.write(chunk[:room])
                    captured += min(len(chunk), room)
                    capped[stream] |= len(chunk) > room
        value = proc.wait(timeout=2)
        if not native and cloud_pids():
            reject('REMOTE_PROCESS_NOT_QUIESCENT')
        write_json(state_path, dict(phase='EXITED', exitCode=value if value >= 0 else min(255, 128 - value),
            startedAt=started, finishedAt=iso(), truncated=capped))
    except (OSError, ValueError, subprocess.SubprocessError):
        if proc is not None and proc.poll() is None:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGKILL)
        write_json(state_path, dict(phase='UNKNOWN', startedAt=started))

def wire(value):
    print(json.dumps(value, ensure_ascii=True, separators=(',', ':')))

def collect(control, work, state, paths):
    for stream in ('stdout', 'stderr'):
        with open(os.path.join(control, stream), 'rb') as handle:
            data = handle.read(1048577)
        entry = file_entry(stream, data)
        del entry['path']
        wire(dict(kind='log', stream=stream, truncated=state['truncated'][stream], **entry))
    total = 0
    count = 0
    selected = set()
    # Export roots may be individual files or directories. Walk from the requested roots only.
    for prefix in paths:
        parts = validated_path(prefix)
        choice = os.path.join(work, *parts)
        with descend(work, parts[:-1]) as parent:
            info = os.stat(parts[-1], dir_fd=parent, follow_symlinks=False)
        candidates = [prefix]
        if stat.S_ISDIR(info.st_mode):
            candidates = []
            for root, dirs, files in os.walk(choice, followlinks=False):
                if any(os.path.islink(os.path.join(root, name)) for name in dirs):
                    reject('REMOTE_EXPORT_UNSAFE')
                candidates.extend(os.path.relpath(os.path.join(root, file), work) for file in files)
                if len(candidates) > 5000:
                    reject('REMOTE_EXPORT_LIMIT')
        for path in candidates:
            if path in selected:
                continue
            parts = validated_path(path)
            with descend(work, parts[:-1]) as fd:
                data = read_at(fd, parts[-1], 8 * 1024 * 1024)
            total += len(data)
            count += 1
            if total > EXPORT_LIMIT or count > 5000:
                reject('REMOTE_EXPORT_LIMIT')
            selected.add(path)
            wire(dict(kind='file', **file_entry(path, data)))
    wire(dict(kind='end', totalBytes=total))

def job(root, request, source):
    jid = request['id']
    if len(jid) != 64 or any(value not in '0123456789abcdef' for value in jid):
        reject('REMOTE_JOB_INVALID')
    native = request['native']
    spool = request['spool']
    target = os.path.join(spool, jid)
    work = os.path.join(target, 'work')
    control = os.path.join(target, 'control')
    action = request['action']
    state_path = os.path.join(control, 'state.json')
    if action == 'prepare':
        os.makedirs(control, mode=0o700, exist_ok=True)
        if not native:
            os.chmod(target, 0o711)
    if not os.path.isdir(control):
        if action == 'cleanup' and os.path.isdir(target):
            shutil.rmtree(target)
        return dict(phase='MISSING')
    with open(os.path.join(control, 'run.lock'), 'a') as gate:
        fcntl.flock(gate, fcntl.LOCK_EX)
        state = read_json(state_path) if os.path.exists(state_path) else dict(phase='MISSING')
        if action == 'prepare' and state['phase'] == 'MISSING':
            probe(spool, native)
            if os.path.exists(work):
                shutil.rmtree(work)
            os.mkdir(work, mode=0o755)
            ingest(work, base64.b64decode(request['archive'], validate=True), request['archiveHash'])
            if not native:
                for parent, dirs, files in os.walk(work):
                    os.chown(parent, RUN_UID, RUN_UID)
                    for name in files:
                        os.chown(os.path.join(parent, name), RUN_UID, RUN_UID)
            script = os.path.join(control, 'controller.py')
            with open(script, 'w', encoding='utf8') as handle:
                handle.write(source)
            state = dict(phase='CREATED')
            write_json(state_path, state)
        if action == 'start' and state['phase'] == 'CREATED':
            write_json(state_path, dict(phase='STARTING', at=time.time()))
            broker = request.get('broker')
            if broker:
                for side in ('broker.in', 'broker.out'):
                    with open(os.path.join(control, side), 'xb'):
                        pass
            manager_config = dict(argv=request['argv'], cwd=request.get('cwd'), timeout=request['timeout'],
                output=request['output'], native=native, broker=broker)
            write_json(os.path.join(control, 'command.json'), manager_config)
            subprocess.Popen([sys.executable, os.path.join(control, 'controller.py'), 'manager', control, work],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True, close_fds=True)
            return dict(phase='RUNNING')
        if state['phase'] == 'STARTING' and time.time() - state['at'] > 5 or state['phase'] == 'RUNNING' and not controller_alive(state):
            state = dict(phase='UNKNOWN')
            write_json(state_path, state)
        if action == 'stop' and state['phase'] in ('STARTING', 'RUNNING'):
            with open(os.path.join(control, 'cancel'), 'a'):
                pass
        if action == 'stop' and state['phase'] == 'UNKNOWN':
            if not native:
                for pid in cloud_pids():
                    with contextlib.suppress(ProcessLookupError):
                        os.kill(pid, signal.SIGKILL)
                if cloud_pids():
                    return state
            state = dict(phase='MISSING')
            write_json(state_path, state)
        if action == 'broker_response':
            if state['phase'] != 'RUNNING':
                reject('REMOTE_BROKER_CLOSED')
            data = base64.b64decode(request['data'], validate=True)
            config = read_json(os.path.join(control, 'command.json'))['broker']
            offset = request['offset']
            if not config or not 0 <= offset < config['maxBytes'] or not data or offset + len(data) > config['maxBytes']:
                reject('REMOTE_BROKER_LIMIT')
            with open(os.path.join(control, 'broker.in'), 'r+b', buffering=0) as replies:
                end = replies.seek(0, os.SEEK_END)
                if offset == end:
                    replies.write(data)
                elif offset > end or replies.seek(offset) != offset or replies.read(len(data)) != data:
                    reject('REMOTE_BROKER_CONFLICT')
            return dict(phase='RUNNING')
        if action == 'inspect' and state['phase'] == 'RUNNING' and 'brokerOffset' in request:
            with open(os.path.join(control, 'broker.out'), 'rb') as messages:
                messages.seek(request['brokerOffset'])
                state['brokerData'] = base64.b64encode(messages.read(65536)).decode('ascii')
        if action == 'collect':
            if state['phase'] != 'EXITED':
                reject('REMOTE_OUTPUT_UNAVAILABLE')
            collect(control, work, state, request['paths'])
            return None
        if action == 'cleanup':
            if state['phase'] in ('STARTING', 'RUNNING', 'UNKNOWN'):
                reject('REMOTE_JOB_UNCONFIRMED')
            shutil.rmtree(target)
            return dict(phase='MISSING')
        return dict(state, phase='RUNNING' if state['phase'] == 'STARTING' else state['phase'])

def main():
    if sys.argv[1] == 'manager':
        control, work = sys.argv[2:4]
        manager(read_json(os.path.join(control, 'command.json')), control, work)
        return
    if sys.argv[1] == 'file':
        upload, expected = sys.argv[2:4]
        fd = os.open(upload, os.O_RDONLY | NOFOLLOW)
        with os.fdopen(fd, 'rb') as handle:
            data = handle.read(66 * 1024 * 1024)
        os.unlink(upload)
        if digest(data) != expected:
            reject('REMOTE_TRANSPORT_MISMATCH')
        output_path = sys.argv[4]
    elif sys.argv[1] == 'inline':
        data = base64.b64decode(sys.argv[2], validate=True)
        output_path = sys.argv[3]
    else:
        data = sys.stdin.buffer.read(66 * 1024 * 1024)
        output_path = ''
    request = json.loads(data)
    native = request['native']
    root, spool = request['root'], request['spool']
    if native and (os.path.commonpath([root, spool]) in (root, spool)):
        reject('REMOTE_SPOOL_OVERLAP')
    safe_spool(spool, native)
    action = request['action']
    if action == 'probe':
        probe(spool, native)
        value = dict(ready=True)
    elif action in ('list', 'tree', 'read', 'read_many', 'write'):
        value = workspace(root, spool, request)
    else:
        source = base64.b64decode(request['source']).decode('utf8') if action == 'prepare' else ''
        if output_path:
            fd = os.open(output_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | NOFOLLOW, 0o644)
            with os.fdopen(fd, 'w', encoding='ascii') as results:
                os.fchmod(fd, 0o644)
                with contextlib.redirect_stdout(results):
                    value = job(root, request, source)
        else:
            value = job(root, request, source)
    if value is not None:
        wire(value)

try:
    main()
except (OSError, ValueError, KeyError, tarfile.TarError, subprocess.SubprocessError) as error:
    if isinstance(error, FileNotFoundError):
        code = 'REMOTE_PATH_NOT_FOUND'
    else:
        code = str(error) if type(error) is ValueError and str(error).startswith('REMOTE_') else 'REMOTE_OPERATION_FAILED'
    sys.stderr.write('HORAE_REMOTE:' + code + '\n')
    sys.exit(70)
`;
