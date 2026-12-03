#![no_std]
#![no_main]
#![allow(unsafe_op_in_unsafe_fn)]
#[cfg(not(all(windows, target_arch = "x86_64")))]
compile_error!("The G1 host helper supports Windows x64 only");

// Deliberately no CRT, allocator framework, JSON parser or third-party dependency.
// All input is bounded. Secrets enter only through inherited stdin, never argv.
use core::{
    ffi::c_void,
    ptr::{null, null_mut},
};
mod project;
mod document_guard;
mod sandbox;
type Handle = *mut c_void;
const LIMIT: usize = 4_194_304;
const CRYPTO_LIMIT: usize = 65_536;
#[repr(C)]
struct Blob {
    size: u32,
    data: *mut u8,
}
#[repr(C)]
struct SecurityAttributes {
    size: u32,
    descriptor: Handle,
    inherit: i32,
}
#[repr(C)]
struct Overlapped {
    internal: usize,
    internal_high: usize,
    offset: u64,
    event: Handle,
}

#[link(name = "kernel32", kind = "raw-dylib")]
unsafe extern "system" {
    fn GetStdHandle(n: u32) -> Handle;
    fn ReadFile(
        h: Handle,
        buffer: *mut u8,
        size: u32,
        read: *mut u32,
        overlapped: *mut Overlapped,
    ) -> i32;
    fn WriteFile(
        h: Handle,
        buffer: *const u8,
        size: u32,
        written: *mut u32,
        overlapped: *mut Overlapped,
    ) -> i32;
    fn GetLastError() -> u32;
    fn ExitProcess(code: u32) -> !;
    fn CloseHandle(h: Handle) -> i32;
    fn GetProcessHeap() -> Handle;
    fn HeapAlloc(heap: Handle, flags: u32, size: usize) -> *mut u8;
    fn HeapFree(heap: Handle, flags: u32, memory: *mut u8) -> i32;
    fn LocalFree(memory: Handle) -> Handle;
    fn GetCurrentProcess() -> Handle;
    fn GetCurrentProcessId() -> u32;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
    fn ProcessIdToSessionId(pid: u32, session: *mut u32) -> i32;
    fn CreateEventW(
        attributes: *const SecurityAttributes,
        manual: i32,
        initial: i32,
        name: *const u16,
    ) -> Handle;
    fn WaitForMultipleObjects(
        count: u32,
        handles: *const Handle,
        all: i32,
        milliseconds: u32,
    ) -> u32;
    fn GetOverlappedResult(
        h: Handle,
        overlapped: *mut Overlapped,
        bytes: *mut u32,
        wait: i32,
    ) -> i32;
    fn CancelIoEx(h: Handle, overlapped: *mut Overlapped) -> i32;
    fn CreateNamedPipeW(
        name: *const u16,
        open_mode: u32,
        pipe_mode: u32,
        max_instances: u32,
        out_size: u32,
        in_size: u32,
        timeout: u32,
        attributes: *const SecurityAttributes,
    ) -> Handle;
    fn ConnectNamedPipe(pipe: Handle, overlapped: *mut Overlapped) -> i32;
    fn DisconnectNamedPipe(pipe: Handle) -> i32;
    fn GetNamedPipeClientProcessId(pipe: Handle, pid: *mut u32) -> i32;
    fn GetTickCount64() -> u64;
}
#[link(name = "crypt32", kind = "raw-dylib")]
unsafe extern "system" {
    fn CryptProtectData(
        input: *const Blob,
        description: *const u16,
        entropy: *const Blob,
        reserved: Handle,
        prompt: Handle,
        flags: u32,
        output: *mut Blob,
    ) -> i32;
    fn CryptUnprotectData(
        input: *const Blob,
        description: *mut *mut u16,
        entropy: *const Blob,
        reserved: Handle,
        prompt: Handle,
        flags: u32,
        output: *mut Blob,
    ) -> i32;
}
#[link(name = "advapi32", kind = "raw-dylib")]
unsafe extern "system" {
    fn OpenProcessToken(process: Handle, access: u32, token: *mut Handle) -> i32;
    fn GetTokenInformation(
        token: Handle,
        class: u32,
        information: Handle,
        length: u32,
        needed: *mut u32,
    ) -> i32;
    fn ConvertSidToStringSidW(sid: Handle, result: *mut *mut u16) -> i32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        sddl: *const u16,
        revision: u32,
        descriptor: *mut Handle,
        size: *mut u32,
    ) -> i32;
}

unsafe fn input() -> Handle {
    GetStdHandle(-10i32 as u32)
}
unsafe fn output() -> Handle {
    GetStdHandle(-11i32 as u32)
}
unsafe fn read_exact(handle: Handle, mut buffer: *mut u8, mut size: usize) -> bool {
    while size > 0 {
        let mut n = 0;
        if ReadFile(handle, buffer, size as u32, &mut n, null_mut()) == 0 || n == 0 {
            return false;
        }
        buffer = buffer.add(n as usize);
        size -= n as usize;
    }
    true
}
unsafe fn write_all(handle: Handle, mut buffer: *const u8, mut size: usize) -> bool {
    while size > 0 {
        let mut n = 0;
        if WriteFile(handle, buffer, size as u32, &mut n, null_mut()) == 0 || n == 0 {
            return false;
        }
        buffer = buffer.add(n as usize);
        size -= n as usize;
    }
    true
}
unsafe fn frame(buffer: *const u8, size: usize) -> bool {
    write_all(output(), (size as u32).to_le_bytes().as_ptr(), 4)
        && write_all(output(), buffer, size)
}
unsafe fn fail(code: u32) -> ! {
    let bytes = code.to_le_bytes();
    write_all(output(), [1u8].as_ptr(), 1);
    write_all(output(), bytes.as_ptr(), 4);
    ExitProcess(1)
}
unsafe fn clear(buffer: *mut u8, size: usize) {
    for i in 0..size {
        core::ptr::write_volatile(buffer.add(i), 0);
    }
}

unsafe fn crypto(opcode: u8) -> ! {
    let buffer = HeapAlloc(GetProcessHeap(), 0, CRYPTO_LIMIT);
    if buffer.is_null() {
        fail(8);
    }
    let mut size = 0;
    loop {
        if size == CRYPTO_LIMIT {
            clear(buffer, size);
            fail(122);
        }
        let mut n = 0;
        let ok = ReadFile(
            input(),
            buffer.add(size),
            (CRYPTO_LIMIT - size) as u32,
            &mut n,
            null_mut(),
        );
        if ok == 0 && GetLastError() != 109 {
            clear(buffer, size);
            fail(GetLastError());
        }
        if n == 0 {
            break;
        }
        size += n as usize;
    }
    if size == 0 {
        fail(87);
    }
    let source = Blob {
        size: size as u32,
        data: buffer,
    };
    let mut result = Blob {
        size: 0,
        data: null_mut(),
    };
    let ok = if opcode == b'P' {
        CryptProtectData(
            &source,
            null(),
            null(),
            null_mut(),
            null_mut(),
            1,
            &mut result,
        )
    } else {
        CryptUnprotectData(
            &source,
            null_mut(),
            null(),
            null_mut(),
            null_mut(),
            1,
            &mut result,
        )
    };
    let error = GetLastError();
    clear(buffer, size);
    HeapFree(GetProcessHeap(), 0, buffer);
    if ok == 0 {
        fail(error);
    }
    let written =
        write_all(output(), [0u8].as_ptr(), 1) && frame(result.data, result.size as usize);
    clear(result.data, result.size as usize);
    LocalFree(result.data.cast());
    ExitProcess(if written { 0 } else { 1 });
}

// Obtain this logon's SID, not Everyone or the broader user identity. The DACL is
// present atomically at pipe creation and restricted to logon + LocalSystem.
unsafe fn security_descriptor() -> Handle {
    let mut token = null_mut();
    if OpenProcessToken(GetCurrentProcess(), 8, &mut token) == 0 {
        fail(GetLastError());
    }
    let mut needed = 0;
    GetTokenInformation(token, 2, null_mut(), 0, &mut needed);
    if needed == 0 || needed > LIMIT as u32 {
        CloseHandle(token);
        fail(122);
    }
    let groups = HeapAlloc(GetProcessHeap(), 8, needed as usize);
    if groups.is_null() {
        CloseHandle(token);
        fail(8);
    }
    if GetTokenInformation(token, 2, groups.cast(), needed, &mut needed) == 0 {
        fail(GetLastError());
    }
    CloseHandle(token);
    #[repr(C)]
    struct SidAndAttributes {
        sid: Handle,
        attributes: u32,
    }
    let count = *(groups.cast::<u32>());
    let entries = groups.add(8).cast::<SidAndAttributes>(); // Windows x64 TOKEN_GROUPS alignment.
    let mut sid_string: *mut u16 = null_mut();
    for i in 0..count as usize {
        let entry = &*entries.add(i);
        if entry.attributes & 0xc0000000 == 0xc0000000 {
            if ConvertSidToStringSidW(entry.sid, &mut sid_string) == 0 {
                fail(GetLastError());
            }
            break;
        }
    }
    HeapFree(GetProcessHeap(), 0, groups);
    if sid_string.is_null() {
        fail(1312);
    }
    let mut sddl = [0u16; 256];
    let prefix = b"D:P(A;;GA;;;SY)(A;;GA;;;";
    for (i, b) in prefix.iter().enumerate() {
        sddl[i] = *b as u16;
    }
    let mut length = prefix.len();
    let mut i = 0;
    while *sid_string.add(i) != 0 {
        if length >= 250 {
            fail(122);
        }
        sddl[length] = *sid_string.add(i);
        length += 1;
        i += 1;
    }
    sddl[length] = b')' as u16;
    LocalFree(sid_string.cast());
    let mut descriptor = null_mut();
    if ConvertStringSecurityDescriptorToSecurityDescriptorW(
        sddl.as_ptr(),
        1,
        &mut descriptor,
        null_mut(),
    ) == 0
    {
        fail(GetLastError());
    }
    descriptor
}

unsafe fn wait_io(pipe: Handle, ov: &mut Overlapped, parent: Handle, wait_ms: u32) -> Option<u32> {
    let handles = [ov.event, parent];
    let wait = WaitForMultipleObjects(2, handles.as_ptr(), 0, wait_ms);
    if wait == 1 {
        ExitProcess(0);
    }
    let mut n = 0;
    if wait != 0 {
        CancelIoEx(pipe, ov);
        // OVERLAPPED and buffers remain alive until cancellation completes.
        GetOverlappedResult(pipe, ov, &mut n, 1);
        return None;
    }
    if GetOverlappedResult(pipe, ov, &mut n, 0) == 0 {
        None
    } else {
        Some(n)
    }
}

unsafe fn pipe_io(
    pipe: Handle,
    parent: Handle,
    buffer: *mut u8,
    size: usize,
    writing: bool,
    deadline: u64,
) -> bool {
    let mut offset = 0;
    while offset < size {
        let now = GetTickCount64();
        if now >= deadline {
            return false;
        }
        let event = CreateEventW(null(), 1, 0, null());
        if event.is_null() {
            return false;
        }
        let mut ov = Overlapped {
            internal: 0,
            internal_high: 0,
            offset: 0,
            event,
        };
        let mut bytes = 0;
        let ok = if writing {
            WriteFile(
                pipe,
                buffer.add(offset),
                (size - offset) as u32,
                &mut bytes,
                &mut ov,
            )
        } else {
            ReadFile(
                pipe,
                buffer.add(offset),
                (size - offset) as u32,
                &mut bytes,
                &mut ov,
            )
        };
        let result = if ok != 0 {
            Some(bytes)
        } else if GetLastError() == 997 {
            wait_io(pipe, &mut ov, parent, (deadline - now).min(10000) as u32)
        } else {
            None
        };
        CloseHandle(event);
        match result {
            Some(n) if n > 0 => offset += n as usize,
            _ => return false,
        }
    }
    true
}

unsafe fn server() -> ! {
    let mut header = [0u8; 6];
    if !read_exact(input(), header.as_mut_ptr(), 6) {
        fail(87);
    }
    let parent_pid = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
    let name_length = u16::from_le_bytes([header[4], header[5]]) as usize;
    if name_length == 0 || name_length > 120 {
        fail(87);
    }
    let mut name_bytes = [0u8; 120];
    if !read_exact(input(), name_bytes.as_mut_ptr(), name_length) {
        fail(87);
    }
    let mut name = [0u16; 160];
    let prefix = b"\\\\.\\pipe\\";
    for (i, b) in prefix.iter().enumerate() {
        name[i] = *b as u16;
    }
    for i in 0..name_length {
        let b = name_bytes[i];
        if !b.is_ascii_alphanumeric() && b != b'-' && b != b'_' && b != b'.' {
            fail(87);
        }
        name[prefix.len() + i] = b as u16;
    }
    let parent = OpenProcess(0x00100000, 0, parent_pid);
    if parent.is_null() {
        fail(GetLastError());
    }
    let descriptor = security_descriptor();
    let attributes = SecurityAttributes {
        size: core::mem::size_of::<SecurityAttributes>() as u32,
        descriptor,
        inherit: 0,
    };
    let pipe = CreateNamedPipeW(
        name.as_ptr(),
        3 | 0x00080000 | 0x40000000,
        8,
        1,
        LIMIT as u32,
        LIMIT as u32,
        5000,
        &attributes,
    );
    let error = GetLastError();
    LocalFree(descriptor);
    if pipe == -1isize as Handle {
        fail(error);
    }
    let buffer = HeapAlloc(GetProcessHeap(), 0, LIMIT);
    if buffer.is_null() {
        fail(8);
    }
    if !frame(b"READY".as_ptr(), 5) {
        ExitProcess(0);
    }
    loop {
        let event = CreateEventW(null(), 1, 0, null());
        if event.is_null() {
            fail(GetLastError());
        }
        let mut ov = Overlapped {
            internal: 0,
            internal_high: 0,
            offset: 0,
            event,
        };
        let ok = ConnectNamedPipe(pipe, &mut ov);
        let error = GetLastError();
        let connected = ok != 0
            || error == 535
            || (error == 997 && wait_io(pipe, &mut ov, parent, u32::MAX).is_some());
        CloseHandle(event);
        if !connected {
            DisconnectNamedPipe(pipe);
            continue;
        }
        let mut client_pid = 0;
        let mut client_session = 0;
        let mut own_session = 0;
        if GetNamedPipeClientProcessId(pipe, &mut client_pid) == 0
            || ProcessIdToSessionId(client_pid, &mut client_session) == 0
            || ProcessIdToSessionId(GetCurrentProcessId(), &mut own_session) == 0
            || client_session != own_session
        {
            DisconnectNamedPipe(pipe);
            continue;
        }
        let deadline = GetTickCount64() + 10000;
        let mut size_bytes = [0u8; 4];
        if !pipe_io(pipe, parent, size_bytes.as_mut_ptr(), 4, false, deadline) {
            DisconnectNamedPipe(pipe);
            continue;
        }
        let size = u32::from_le_bytes(size_bytes) as usize;
        if size == 0 || size > LIMIT || !pipe_io(pipe, parent, buffer, size, false, deadline) {
            DisconnectNamedPipe(pipe);
            continue;
        }
        if !frame(buffer, size) {
            ExitProcess(0);
        }
        clear(buffer, size);
        if !read_exact(input(), size_bytes.as_mut_ptr(), 4) {
            ExitProcess(0);
        }
        let size = u32::from_le_bytes(size_bytes) as usize;
        if size == 0 || size > LIMIT || !read_exact(input(), buffer, size) {
            ExitProcess(2);
        }
        let deadline = GetTickCount64() + 10000;
        pipe_io(pipe, parent, size_bytes.as_mut_ptr(), 4, true, deadline);
        pipe_io(pipe, parent, buffer, size, true, deadline);
        let mut acknowledged = 0;
        pipe_io(pipe, parent, &mut acknowledged, 1, false, deadline);
        clear(buffer, size);
        DisconnectNamedPipe(pipe);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn mainCRTStartup() -> ! {
    unsafe {
        let mut opcode = 0;
        if !read_exact(input(), &mut opcode, 1) {
            fail(87);
        }
        match opcode {
            b'P' | b'U' => crypto(opcode),
            b'S' => server(),
            b'I' => project::session(),
            b'D' => project::document_session(),
            b'Q' => document_guard::inspect(),
            b'G' => document_guard::guard(),
            b'V' => document_guard::observe(),
            b'X' => sandbox::sid(),
            b'Y' => sandbox::launch(),
            b'Z' => sandbox::cleanup(),
            _ => fail(87),
        }
    }
}
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    unsafe { ExitProcess(101) }
}

// LLVM may emit these freestanding intrinsics; volatile loops prevent recursive lowering.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn memset(dest: *mut u8, value: i32, count: usize) -> *mut u8 {
    for i in 0..count {
        core::ptr::write_volatile(dest.add(i), value as u8);
    }
    dest
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn memcpy(dest: *mut u8, source: *const u8, count: usize) -> *mut u8 {
    for i in 0..count {
        core::ptr::write_volatile(dest.add(i), core::ptr::read_volatile(source.add(i)));
    }
    dest
}
