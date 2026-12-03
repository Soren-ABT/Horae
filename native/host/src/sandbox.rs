//! AppContainer startup with explicit stdio inheritance and a kill-on-close job.
use super::*;

#[repr(C)]
struct StartupInfo {
    size: u32,
    reserved: Handle,
    desktop: Handle,
    title: Handle,
    dimensions: [u32; 7],
    flags: u32,
    show_window: u16,
    reserved_size: u16,
    reserved_data: Handle,
    stdin: Handle,
    stdout: Handle,
    stderr: Handle,
}
#[repr(C)]
struct StartupInfoEx {
    info: StartupInfo,
    attributes: Handle,
}
#[repr(C)]
struct ProcessInfo {
    process: Handle,
    thread: Handle,
    process_id: u32,
    thread_id: u32,
}
#[repr(C)]
struct Capabilities {
    sid: Handle,
    capabilities: Handle,
    count: u32,
    reserved: u32,
}
const _: () = assert!(core::mem::size_of::<StartupInfo>() == 104);

#[link(name = "userenv", kind = "raw-dylib")]
unsafe extern "system" {
    fn DeriveAppContainerSidFromAppContainerName(name: *const u16, sid: *mut Handle) -> i32;
    fn CreateAppContainerProfile(
        name: *const u16,
        display: *const u16,
        description: *const u16,
        caps: Handle,
        count: u32,
        sid: *mut Handle,
    ) -> i32;
    fn DeleteAppContainerProfile(name: *const u16) -> i32;
}
#[link(name = "advapi32", kind = "raw-dylib")]
unsafe extern "system" {
    fn FreeSid(sid: Handle) -> Handle;
}
#[link(name = "kernel32", kind = "raw-dylib")]
unsafe extern "system" {
    fn InitializeProcThreadAttributeList(
        attributes: Handle,
        count: u32,
        flags: u32,
        size: *mut usize,
    ) -> i32;
    fn UpdateProcThreadAttribute(
        attributes: Handle,
        flags: u32,
        attribute: usize,
        value: Handle,
        size: usize,
        previous: Handle,
        length: Handle,
    ) -> i32;
    fn DeleteProcThreadAttributeList(attributes: Handle);
    fn DuplicateHandle(
        source_process: Handle,
        source: Handle,
        target_process: Handle,
        result: *mut Handle,
        access: u32,
        inherit: i32,
        options: u32,
    ) -> i32;
    fn CreateProcessW(
        program: *const u16,
        arguments: *mut u16,
        process_attr: Handle,
        thread_attr: Handle,
        inherit: i32,
        flags: u32,
        env: Handle,
        cwd: *const u16,
        startup: *mut StartupInfo,
        result: *mut ProcessInfo,
    ) -> i32;
    fn CreateJobObjectW(attributes: *const SecurityAttributes, name: *const u16) -> Handle;
    fn SetInformationJobObject(job: Handle, kind: u32, data: Handle, size: u32) -> i32;
    fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
    fn TerminateProcess(process: Handle, exit: u32) -> i32;
    fn ResumeThread(thread: Handle) -> u32;
    fn WaitForSingleObject(handle: Handle, duration: u32) -> u32;
    fn GetExitCodeProcess(process: Handle, code: *mut u32) -> i32;
    fn CreateFileW(
        name: *const u16,
        access: u32,
        share: u32,
        attributes: Handle,
        disposition: u32,
        flags: u32,
        template: Handle,
    ) -> Handle;
}

unsafe fn wide(limit: usize, allow_nul: bool) -> Result<(*mut u16, usize), u32> {
    let mut bytes = [0u8; 2];
    if !read_exact(input(), bytes.as_mut_ptr(), bytes.len()) {
        return Err(87);
    }
    let size = u16::from_le_bytes(bytes) as usize;
    if size == 0 || size > limit {
        return Err(87);
    }
    let text = HeapAlloc(GetProcessHeap(), 8, (size + 1) * 2).cast::<u16>();
    if text.is_null() || !read_exact(input(), text.cast(), size * 2) {
        return Err(8);
    }
    if !allow_nul {
        for index in 0..size {
            if *text.add(index) == 0 {
                return Err(87);
            }
        }
    }
    Ok((text, size))
}

unsafe fn word(limit: usize) -> Result<(*mut u16, usize), u32> {
    wide(limit, false)
}

unsafe fn container_name() -> Result<*mut u16, u32> {
    let (name, length) = word(96)?;
    let prefix = [72, 111, 114, 97, 101, 83, 66, 111, 120];
    if length != prefix.len() + 32 {
        return Err(87);
    }
    for (index, code) in prefix.into_iter().enumerate() {
        if *name.add(index) != code {
            return Err(87);
        }
    }
    for index in prefix.len()..prefix.len() + 32 {
        let code = *name.add(index);
        if !((48..=57).contains(&code) || (97..=102).contains(&code)) {
            return Err(87);
        }
    }
    if *name.add(prefix.len() + 32) != 0 {
        return Err(87);
    }
    Ok(name)
}

unsafe fn sid_of(name: *const u16) -> Result<Handle, u32> {
    let mut sid = null_mut();
    let result = DeriveAppContainerSidFromAppContainerName(name, &mut sid);
    if result < 0 || sid.is_null() {
        Err(result as u32)
    } else {
        Ok(sid)
    }
}

pub unsafe fn sid() -> ! {
    let result = (|| {
        let sid = sid_of(container_name()?)?;
        let mut text: *mut u16 = null_mut();
        if ConvertSidToStringSidW(sid, &mut text) == 0 {
            return Err(GetLastError());
        }
        let mut bytes = [0u8; 256];
        let mut size = 0;
        while size < bytes.len() && *text.add(size) != 0 {
            bytes[size] = *text.add(size) as u8;
            size += 1;
        }
        write_all(output(), bytes.as_ptr(), size);
        FreeSid(sid);
        LocalFree(text.cast());
        Ok(0)
    })();
    exit(result)
}

pub unsafe fn cleanup() -> ! {
    let result = container_name().and_then(|name| {
        let status = DeleteAppContainerProfile(name);
        if status < 0 && status as u32 != 0x80070002 {
            return Err(status as u32);
        }
        Ok(0)
    });
    exit(result)
}

unsafe fn attribute(list: Handle, kind: usize, data: Handle, bytes: usize) -> Result<(), u32> {
    if UpdateProcThreadAttribute(list, 0, kind, data, bytes, null_mut(), null_mut()) == 0 {
        Err(GetLastError())
    } else {
        Ok(())
    }
}

unsafe fn is_container(process: Handle) -> bool {
    let mut token = null_mut();
    if OpenProcessToken(process, 8, &mut token) == 0 {
        return false;
    }
    let mut value = 0u32;
    let mut needed = 0u32;
    let ok = GetTokenInformation(token, 29, (&mut value as *mut u32).cast(), 4, &mut needed) != 0;
    CloseHandle(token);
    ok && value == 1
}

unsafe fn spawn(
    sid: Handle,
    program: *const u16,
    arguments: *mut u16,
    marker: *const u16,
    environment: *mut u16,
) -> Result<u32, u32> {
    let mut bytes = 0;
    InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut bytes);
    let attributes: Handle = HeapAlloc(GetProcessHeap(), 8, bytes).cast();
    if attributes.is_null() || InitializeProcThreadAttributeList(attributes, 2, 0, &mut bytes) == 0
    {
        return Err(GetLastError());
    }
    let mut caps = Capabilities {
        sid,
        capabilities: null_mut(),
        count: 0,
        reserved: 0,
    };
    attribute(
        attributes,
        0x00020009,
        (&mut caps as *mut Capabilities).cast(),
        core::mem::size_of::<Capabilities>(),
    )?;
    let mut handles = [null_mut(); 3];
    for (index, stream) in [0xfffffff6, 0xfffffff5, 0xfffffff4].into_iter().enumerate() {
        let current = GetCurrentProcess();
        if DuplicateHandle(
            current,
            GetStdHandle(stream),
            current,
            &mut handles[index],
            0,
            1,
            2,
        ) == 0
        {
            return Err(GetLastError());
        }
    }
    attribute(
        attributes,
        0x00020002,
        handles.as_mut_ptr().cast(),
        core::mem::size_of_val(&handles),
    )?;
    let mut startup: StartupInfoEx = core::mem::zeroed();
    startup.info.size = core::mem::size_of::<StartupInfoEx>() as u32;
    startup.info.flags = 0x100;
    startup.info.stdin = handles[0];
    startup.info.stdout = handles[1];
    startup.info.stderr = handles[2];
    startup.attributes = attributes;

    let job = CreateJobObjectW(null(), null());
    let mut limits = [0u64; 18];
    limits[2] = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE at byte 16.
    if job.is_null() || SetInformationJobObject(job, 9, limits.as_mut_ptr().cast(), 144) == 0 {
        return Err(GetLastError());
    }
    let mut child: ProcessInfo = core::mem::zeroed();
    let launched = CreateProcessW(
        program,
        arguments,
        null_mut(),
        null_mut(),
        1,
        0x08080404,
        environment.cast(),
        null(),
        &mut startup.info,
        &mut child,
    );
    let launch_error = GetLastError();
    DeleteProcThreadAttributeList(attributes);
    for handle in handles {
        CloseHandle(handle);
    }
    if launched == 0 {
        return Err(launch_error | 0x0100_0000);
    }
    if !is_container(child.process) {
        TerminateProcess(child.process, 125);
        CloseHandle(job);
        return Err(5);
    }
    if AssignProcessToJobObject(job, child.process) == 0 {
        let failed = GetLastError();
        TerminateProcess(child.process, 125);
        CloseHandle(job);
        return Err(failed);
    }
    if ResumeThread(child.thread) == u32::MAX {
        let failed = GetLastError();
        CloseHandle(job);
        return Err(failed);
    }
    let proof = CreateFileW(marker, 0x40000000, 0, null_mut(), 1, 0x80, null_mut());
    if proof as usize == usize::MAX {
        let failed = GetLastError();
        CloseHandle(job);
        return Err(failed);
    }
    write_all(proof, b"appcontainer-job-v1".as_ptr(), 19);
    CloseHandle(proof);
    CloseHandle(child.thread);
    let waited = WaitForSingleObject(child.process, u32::MAX);
    let mut code = 125;
    let settled = waited == 0 && GetExitCodeProcess(child.process, &mut code) != 0;
    CloseHandle(job);
    CloseHandle(child.process);
    if settled { Ok(code) } else { Err(31) }
}

pub unsafe fn launch() -> ! {
    let result = (|| {
        let name = container_name()?;
        let (program, _) = word(32_760)?;
        let (arguments, _) = word(32_760)?;
        let (marker, _) = word(32_760)?;
        let (environment, size) = wide(32_760, true)?;
        if size < 2 || *environment.add(size - 1) != 0 || *environment.add(size - 2) != 0 {
            return Err(87);
        }
        let mut sid = null_mut();
        let status = CreateAppContainerProfile(name, name, name, null_mut(), 0, &mut sid);
        if status < 0 {
            return Err(status as u32);
        }
        let result = spawn(sid, program, arguments, marker, environment);
        FreeSid(sid);
        DeleteAppContainerProfile(name);
        result
    })();
    exit(result)
}

unsafe fn exit(result: Result<u32, u32>) -> ! {
    match result {
        Ok(code) => ExitProcess(code),
        Err(code) => {
            let mut text = *b"HORAE_SANDBOX_WIN32:00000000\n";
            let digits = b"0123456789abcdef";
            for index in 0..8 {
                text[20 + index] = digits[((code >> ((7 - index) * 4)) & 15) as usize];
            }
            write_all(GetStdHandle(0xfffffff4), text.as_ptr(), text.len());
            ExitProcess(125)
        }
    }
}
