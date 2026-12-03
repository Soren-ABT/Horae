//! Fixed PDF-parser resource/lifecycle guard. This is not a filesystem/network sandbox.
//! Never terminates a PID: only the unnamed job after verifying and assigning its process handle.
use super::*;
const UNSAFE: u32 = 0xe0020001;
const STALE: u32 = 0xe0020002;
const MEMORY: usize = 768 * 1024 * 1024;
const TIME_MS: u32 = 60_000;
#[repr(C)]
struct BasicProcess {
    exit_status: i32,
    peb: Handle,
    affinity: usize,
    priority: i32,
    pid: usize,
    parent: usize,
}
#[repr(C)]
struct BasicLimits {
    process_time: i64,
    job_time: i64,
    flags: u32,
    min_working_set: usize,
    max_working_set: usize,
    active_processes: u32,
    affinity: usize,
    priority: u32,
    scheduling: u32,
}
#[repr(C)]
struct ExtendedLimits {
    basic: BasicLimits,
    io: [u64; 6],
    process_memory: usize,
    job_memory: usize,
    peak_process: usize,
    peak_job: usize,
}
const _: () = assert!(core::mem::size_of::<BasicProcess>() == 48);
const _: () = assert!(core::mem::size_of::<ExtendedLimits>() == 144);
#[link(name = "kernel32", kind = "raw-dylib")]
unsafe extern "system" {
    fn GetModuleHandleW(name: *const u16) -> Handle;
    fn GetProcAddress(module: Handle, name: *const u8) -> Handle;
    fn GetProcessTimes(
        process: Handle,
        creation: *mut u64,
        exit: *mut u64,
        kernel: *mut u64,
        user: *mut u64,
    ) -> i32;
    fn QueryFullProcessImageNameW(
        process: Handle,
        flags: u32,
        name: *mut u16,
        size: *mut u32,
    ) -> i32;
    fn CompareStringOrdinal(
        a: *const u16,
        a_len: i32,
        b: *const u16,
        b_len: i32,
        ignore: i32,
    ) -> i32;
    fn CreateJobObjectW(attributes: *const SecurityAttributes, name: *const u16) -> Handle;
    fn SetInformationJobObject(job: Handle, class: u32, data: Handle, size: u32) -> i32;
    fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
    fn WaitForSingleObject(handle: Handle, milliseconds: u32) -> u32;
    fn GetExitCodeProcess(process: Handle, code: *mut u32) -> i32;
    fn SetEvent(event: Handle) -> i32;
    fn CreateThread(
        attributes: *const SecurityAttributes,
        stack: usize,
        entry: unsafe extern "system" fn(Handle) -> u32,
        arg: Handle,
        flags: u32,
        id: *mut u32,
    ) -> Handle;
    fn CreateTimerQueueTimer(
        timer: *mut Handle,
        queue: Handle,
        callback: unsafe extern "system" fn(Handle, u8),
        arg: Handle,
        due: u32,
        period: u32,
        flags: u32,
    ) -> i32;
}
unsafe fn error(code: u32) -> ! {
    let mut bytes = [1u8; 5];
    bytes[1..].copy_from_slice(&code.to_le_bytes());
    frame(bytes.as_ptr(), bytes.len());
    ExitProcess(1)
}
unsafe extern "system" fn deadline(_: Handle, _: u8) {
    ExitProcess(124)
}
unsafe fn setup_deadline() {
    let mut timer = null_mut();
    if CreateTimerQueueTimer(&mut timer, null_mut(), deadline, null_mut(), 75_000, 0, 8) == 0 {
        error(GetLastError());
    }
}
unsafe fn basic(process: Handle) -> Result<BasicProcess, u32> {
    // Resolve the documented-but-version-sensitive ntdll query at runtime and fail closed.
    let module = GetModuleHandleW([110u16, 116, 100, 108, 108, 46, 100, 108, 108, 0].as_ptr());
    if module.is_null() {
        return Err(UNSAFE);
    }
    let address = GetProcAddress(module, b"NtQueryInformationProcess\0".as_ptr());
    if address.is_null() {
        return Err(UNSAFE);
    }
    let query: unsafe extern "system" fn(Handle, u32, Handle, u32, *mut u32) -> i32 =
        core::mem::transmute(address);
    let mut value: BasicProcess = core::mem::zeroed();
    let mut length = 0;
    if query(
        process,
        0,
        (&mut value as *mut BasicProcess).cast(),
        core::mem::size_of::<BasicProcess>() as u32,
        &mut length,
    ) < 0
        || length as usize != core::mem::size_of::<BasicProcess>()
    {
        return Err(UNSAFE);
    }
    Ok(value)
}
unsafe fn creation(process: Handle) -> Result<u64, u32> {
    let (mut created, mut exited, mut kernel, mut user) = (0, 0, 0, 0);
    if GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) == 0 {
        Err(GetLastError())
    } else {
        Ok(created)
    }
}
unsafe fn image_matches(process: Handle, expected: &[u16]) -> bool {
    let bytes = HeapAlloc(GetProcessHeap(), 0, 4096 * 2).cast::<u16>();
    if bytes.is_null() {
        return false;
    }
    let mut length = 4096;
    let result = QueryFullProcessImageNameW(process, 0, bytes, &mut length) != 0
        && length as usize == expected.len()
        && CompareStringOrdinal(
            bytes,
            length as i32,
            expected.as_ptr(),
            expected.len() as i32,
            1,
        ) == 2;
    HeapFree(GetProcessHeap(), 0, bytes.cast());
    result
}
struct Identity {
    child: u32,
    parent: u32,
    session: u32,
    created: u64,
    parent_created: u64,
}
unsafe fn read_request(attach: bool) -> (u32, u32, u64, u64, u32, *mut u16, usize) {
    let mut header = [0u8; 30];
    let length = if attach { 30 } else { 10 };
    if !read_exact(input(), header.as_mut_ptr(), length) {
        error(87);
    }
    let child = u32::from_le_bytes(header[0..4].try_into().unwrap());
    let parent = u32::from_le_bytes(header[4..8].try_into().unwrap());
    let (created, parent_created, session, path_offset) = if attach {
        (
            u64::from_le_bytes(header[8..16].try_into().unwrap()),
            u64::from_le_bytes(header[16..24].try_into().unwrap()),
            u32::from_le_bytes(header[24..28].try_into().unwrap()),
            28,
        )
    } else {
        (0, 0, 0, 8)
    };
    let count =
        u16::from_le_bytes(header[path_offset..path_offset + 2].try_into().unwrap()) as usize;
    if count < 4
        || count >= 4096
        || child == 0
        || parent == 0
        || child == parent
        || child == GetCurrentProcessId()
    {
        error(87);
    }
    let path = HeapAlloc(GetProcessHeap(), 8, count * 2).cast::<u16>();
    if path.is_null() {
        error(8);
    }
    if !read_exact(input(), path.cast(), count * 2) {
        error(87);
    }
    let expected = core::slice::from_raw_parts(path, count);
    if expected.contains(&0) || expected[1] != 58 || expected[2] != 92 {
        error(87);
    }
    (child, parent, created, parent_created, session, path, count)
}
unsafe fn verified(
    child: u32,
    parent: u32,
    path: &[u16],
    attach: bool,
) -> (Handle, Handle, Identity) {
    let own = basic(GetCurrentProcess()).unwrap_or_else(|e| error(e));
    if own.parent != parent as usize {
        error(UNSAFE);
    }
    let parent_handle = OpenProcess(0x100400, 0, parent);
    if parent_handle.is_null() {
        error(GetLastError());
    }
    let child_handle = OpenProcess(if attach { 0x100501 } else { 0x100400 }, 0, child);
    if child_handle.is_null() {
        error(GetLastError());
    }
    let info = basic(child_handle).unwrap_or_else(|e| error(e));
    let (mut parent_session, mut child_session, mut own_session) = (0, 0, 0);
    let parent_created = creation(parent_handle).unwrap_or_else(|e| error(e));
    let created = creation(child_handle).unwrap_or_else(|e| error(e));
    if info.pid != child as usize
        || info.parent != parent as usize
        || ProcessIdToSessionId(parent, &mut parent_session) == 0
        || ProcessIdToSessionId(child, &mut child_session) == 0
        || ProcessIdToSessionId(GetCurrentProcessId(), &mut own_session) == 0
        || child_session != parent_session
        || child_session != own_session
        || created < parent_created
        || created > creation(GetCurrentProcess()).unwrap_or_else(|e| error(e))
        || WaitForSingleObject(child_handle, 0) != 258
        || WaitForSingleObject(parent_handle, 0) != 258
        || !image_matches(child_handle, path)
        || !image_matches(parent_handle, path)
    {
        error(UNSAFE);
    }
    (
        child_handle,
        parent_handle,
        Identity {
            child,
            parent,
            session: child_session,
            created,
            parent_created,
        },
    )
}
unsafe fn ready(identity: &Identity) {
    let mut bytes = [0u8; 30];
    bytes[1] = 1;
    bytes[2..6].copy_from_slice(&identity.child.to_le_bytes());
    bytes[6..10].copy_from_slice(&identity.parent.to_le_bytes());
    bytes[10..14].copy_from_slice(&identity.session.to_le_bytes());
    bytes[14..22].copy_from_slice(&identity.created.to_le_bytes());
    bytes[22..30].copy_from_slice(&identity.parent_created.to_le_bytes());
    if !frame(bytes.as_ptr(), bytes.len()) {
        ExitProcess(2);
    }
}
pub unsafe fn inspect() -> ! {
    setup_deadline();
    let (child, parent, _, _, _, path, count) = read_request(false);
    let (c, p, identity) = verified(
        child,
        parent,
        core::slice::from_raw_parts(path, count),
        false,
    );
    ready(&identity);
    CloseHandle(c);
    CloseHandle(p);
    ExitProcess(0)
}
/// Read-only recovery observation; the recorded parent need not still exist.
pub unsafe fn observe() -> ! {
    setup_deadline();
    let (child, parent, created, _parent_created, session, path, count) = read_request(true);
    let process = OpenProcess(0x100400, 0, child);
    let state;
    if process.is_null() {
        let code = GetLastError();
        if code != 87 {
            error(code);
        } // ACCESS_DENIED is not evidence of exit.
        state = 1;
    } else {
        let info = basic(process).unwrap_or_else(|e| error(e));
        let actual_created = creation(process).unwrap_or_else(|e| error(e));
        // The process object can remain open after the PID's session/image metadata
        // has disappeared. Bind PID, parent and creation time before checking exit;
        // a signaled matching handle is stronger evidence than a failed metadata query.
        let terminal = if info.pid != child as usize
            || info.parent != parent as usize
            || actual_created != created
        {
            Some(2)
        } else {
            match WaitForSingleObject(process, 0) {
                0 => Some(1),
                258 => None,
                _ => error(GetLastError()),
            }
        };
        if let Some(state) = terminal {
            CloseHandle(process);
            frame([0u8, 3, state].as_ptr(), 3);
            ExitProcess(0)
        }
        let mut actual_session = 0;
        if ProcessIdToSessionId(child, &mut actual_session) == 0 {
            error(GetLastError());
        }
        // Query errors stay errors rather than being mistaken for replacement/exit.
        let image = HeapAlloc(GetProcessHeap(), 0, 4096 * 2).cast::<u16>();
        if image.is_null() {
            error(8);
        }
        let mut image_length = 4096;
        if QueryFullProcessImageNameW(process, 0, image, &mut image_length) == 0 {
            error(GetLastError());
        }
        let same_image = image_length as usize == count
            && CompareStringOrdinal(image, image_length as i32, path, count as i32, 1) == 2;
        if info.pid != child as usize
            || info.parent != parent as usize
            || actual_created != created
            || actual_session != session
            || !same_image
        {
            state = 2;
        } else {
            state = match WaitForSingleObject(process, 0) {
                0 => 1,
                258 => 0,
                _ => error(GetLastError()),
            };
        }
        HeapFree(GetProcessHeap(), 0, image.cast());
        CloseHandle(process);
    }
    frame([0u8, 3, state].as_ptr(), 3);
    ExitProcess(0)
}
unsafe extern "system" fn cancellation(event: Handle) -> u32 {
    let mut byte = 0;
    read_exact(input(), &mut byte, 1); // close/EOF cancels as well; no untrusted command interpretation.
    SetEvent(event);
    0
}
pub unsafe fn guard() -> ! {
    setup_deadline();
    let (child, parent, created, parent_created, session, path, count) = read_request(true);
    let (c, p, identity) = verified(
        child,
        parent,
        core::slice::from_raw_parts(path, count),
        true,
    );
    if identity.created != created
        || identity.parent_created != parent_created
        || identity.session != session
    {
        error(STALE);
    }
    let job = CreateJobObjectW(null(), null());
    if job.is_null() {
        error(GetLastError());
    }
    let mut limits: ExtendedLimits = core::mem::zeroed();
    // No named job/inherited handle, breakaway, active-process or CPU-time admission killing.
    limits.basic.flags = 0x2000 | 0x100 | 0x200;
    limits.process_memory = MEMORY;
    limits.job_memory = MEMORY;
    if SetInformationJobObject(
        job,
        9,
        (&mut limits as *mut ExtendedLimits).cast(),
        core::mem::size_of::<ExtendedLimits>() as u32,
    ) == 0
    {
        error(GetLastError());
    }
    // All identity checks above precede the first operation that can affect this child.
    if AssignProcessToJobObject(job, c) == 0 {
        error(GetLastError());
    }
    let cancel = CreateEventW(null(), 1, 0, null());
    if cancel.is_null() {
        error(GetLastError());
    }
    let reader = CreateThread(null(), 0, cancellation, cancel, 0, null_mut());
    if reader.is_null() {
        error(GetLastError());
    }
    ready(&identity);
    let handles = [c, p, cancel];
    let result = WaitForMultipleObjects(3, handles.as_ptr(), 0, TIME_MS);
    let reason = match result {
        0 => 0,
        1 => 1,
        2 => 3,
        258 => 2,
        _ => 4,
    };
    // Last job handle closes on all paths, including guard termination/crash.
    CloseHandle(job);
    let confirmed = WaitForSingleObject(c, 5000) == 0;
    let mut exit_code = 0;
    let known = confirmed && GetExitCodeProcess(c, &mut exit_code) != 0;
    let mut bytes = [0u8; 8];
    bytes[1] = 2;
    bytes[2] = reason;
    bytes[3] = known as u8;
    bytes[4..8].copy_from_slice(&exit_code.to_le_bytes());
    frame(bytes.as_ptr(), bytes.len());
    CloseHandle(reader);
    CloseHandle(cancel);
    CloseHandle(c);
    CloseHandle(p);
    ExitProcess(if confirmed { 0 } else { 2 })
}
