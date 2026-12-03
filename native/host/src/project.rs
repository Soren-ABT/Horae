//! Read-only import session. Every child open is relative to a retained directory
//! handle and contains exactly one component; no full-path check/open sequence.
use super::*;
const MAX_PATH: usize = 4096;
const MAX_FILE: usize = 1_048_576;
const UNSAFE: u32 = 0xe0010001;
const TOO_LARGE: u32 = 0xe0010002;
#[repr(C)]
struct UnicodeString {
    len: u16,
    max: u16,
    buffer: *const u16,
}
#[repr(C)]
struct ObjectAttributes {
    len: u32,
    root: Handle,
    name: *const UnicodeString,
    flags: u32,
    security: Handle,
    qos: Handle,
}
#[repr(C)]
struct IoStatus {
    status: usize,
    information: usize,
}
#[repr(C)]
#[derive(Clone, Copy)]
struct FileInfo {
    attrs: u32,
    created: u64,
    accessed: u64,
    written: u64,
    volume: u32,
    size_high: u32,
    size_low: u32,
    links: u32,
    id_high: u32,
    id_low: u32,
}
// BY_HANDLE_FILE_INFORMATION packs FILETIME on DWORD alignment, not Rust u64 alignment.
#[repr(C)]
#[derive(Clone, Copy)]
struct RawInfo {
    words: [u32; 13],
}
#[link(name = "ntdll", kind = "raw-dylib")]
unsafe extern "system" {
    fn NtCreateFile(
        out: *mut Handle,
        access: u32,
        attributes: *const ObjectAttributes,
        status: *mut IoStatus,
        allocation: *const i64,
        file_attributes: u32,
        share: u32,
        disposition: u32,
        options: u32,
        ea: Handle,
        ea_len: u32,
    ) -> i32;
}
unsafe extern "system" fn deadline(_: Handle, _: u8) {
    ExitProcess(124)
}
#[link(name = "kernel32", kind = "raw-dylib")]
unsafe extern "system" {
    fn CreateTimerQueueTimer(
        timer: *mut Handle,
        queue: Handle,
        callback: unsafe extern "system" fn(Handle, u8),
        parameter: Handle,
        due: u32,
        period: u32,
        flags: u32,
    ) -> i32;
    fn GetFileInformationByHandle(handle: Handle, info: *mut RawInfo) -> i32;
    fn GetFileInformationByHandleEx(handle: Handle, class: u32, info: Handle, size: u32) -> i32;
    fn GetFinalPathNameByHandleW(handle: Handle, path: *mut u16, size: u32, flags: u32) -> u32;
    fn GetFileType(handle: Handle) -> u32;
    fn GetDriveTypeW(path: *const u16) -> u32;
    fn CompareStringOrdinal(
        a: *const u16,
        a_len: i32,
        b: *const u16,
        b_len: i32,
        ignore: i32,
    ) -> i32;
}
unsafe fn metadata(handle: Handle) -> Result<FileInfo, u32> {
    let mut raw = RawInfo { words: [0; 13] };
    if GetFileType(handle) != 1 || GetFileInformationByHandle(handle, &mut raw) == 0 {
        return Err(UNSAFE);
    }
    let w = raw.words;
    let mut tag = [0u32; 2];
    if GetFileInformationByHandleEx(handle, 9, tag.as_mut_ptr().cast(), 8) == 0 {
        return Err(GetLastError());
    }
    if w[0] & 0x400 != 0 || tag[0] & 0x400 != 0 || tag[1] != 0 {
        return Err(UNSAFE);
    }
    Ok(FileInfo {
        attrs: w[0],
        created: (w[2] as u64) << 32 | w[1] as u64,
        accessed: (w[4] as u64) << 32 | w[3] as u64,
        written: (w[6] as u64) << 32 | w[5] as u64,
        volume: w[7],
        size_high: w[8],
        size_low: w[9],
        links: w[10],
        id_high: w[11],
        id_low: w[12],
    })
}
unsafe fn open(
    parent: Handle,
    name: &[u16],
    directory: bool,
    list_directory: bool,
) -> Result<Handle, u32> {
    let string = UnicodeString {
        len: (name.len() * 2) as u16,
        max: (name.len() * 2) as u16,
        buffer: name.as_ptr(),
    };
    let attrs = ObjectAttributes {
        len: core::mem::size_of::<ObjectAttributes>() as u32,
        root: parent,
        name: &string,
        flags: 0x40,
        security: null_mut(),
        qos: null_mut(),
    };
    let mut io = IoStatus {
        status: 0,
        information: 0,
    };
    let mut handle = null_mut();
    let status = NtCreateFile(
        &mut handle,
        if directory {
            0x1000a0 | if list_directory { 1 } else { 0 }
        } else {
            0x100081
        },
        &attrs,
        &mut io,
        null(),
        0,
        if directory { 3 } else { 1 },
        1,
        0x200000 | 0x20 | if directory { 1 } else { 0x40 },
        null_mut(),
        0,
    );
    if status < 0 {
        return Err(status as u32);
    }
    match metadata(handle) {
        Ok(info) if (info.attrs & 0x10 != 0) == directory => Ok(handle),
        _ => {
            CloseHandle(handle);
            Err(UNSAFE)
        }
    }
}
fn valid_component(name: &[u16]) -> bool {
    if name.is_empty()
        || name.len() > 255
        || name == [46]
        || name == [46, 46]
        || matches!(name.last(), Some(46 | 32))
    {
        return false;
    }
    for c in name {
        if *c < 32 || matches!(*c, 34 | 42 | 47 | 58 | 60 | 62 | 63 | 92 | 124) {
            return false;
        }
    }
    true
}
unsafe fn final_name(handle: Handle, buffer: &mut [u16]) -> Result<usize, u32> {
    let size =
        GetFinalPathNameByHandleW(handle, buffer.as_mut_ptr(), buffer.len() as u32, 1) as usize;
    if size == 0 {
        return Err(GetLastError());
    }
    if size >= buffer.len() {
        return Err(TOO_LARGE);
    }
    Ok(size)
}
unsafe fn contained(handle: Handle, root: &[u16]) -> bool {
    // Heap storage avoids the freestanding executable's small initial stack.
    let buffer = HeapAlloc(GetProcessHeap(), 0, MAX_PATH * 2).cast::<u16>();
    if buffer.is_null() {
        return false;
    }
    let result = match final_name(handle, core::slice::from_raw_parts_mut(buffer, MAX_PATH)) {
        Ok(size) => {
            size >= root.len()
                && CompareStringOrdinal(
                    buffer,
                    root.len() as i32,
                    root.as_ptr(),
                    root.len() as i32,
                    1,
                ) == 2
                && (size == root.len() || *buffer.add(root.len()) == 92 || root.last() == Some(&92))
        }
        _ => false,
    };
    HeapFree(GetProcessHeap(), 0, buffer.cast());
    result
}
unsafe fn close_all(handles: &mut [Handle], count: usize) {
    for handle in &mut handles[..count] {
        CloseHandle(*handle);
        *handle = null_mut();
    }
}
unsafe fn relative(
    root: Handle,
    path: &[u16],
    directory: bool,
    handles: &mut [Handle],
) -> Result<usize, u32> {
    if path.is_empty() {
        return if directory { Ok(0) } else { Err(UNSAFE) };
    }
    let mut count = 0;
    let mut start = 0;
    for end in 0..=path.len() {
        if end != path.len() && path[end] != 47 {
            continue;
        }
        let part = &path[start..end];
        if count >= handles.len() || !valid_component(part) {
            close_all(handles, count);
            return Err(UNSAFE);
        }
        let parent = if count == 0 { root } else { handles[count - 1] };
        // Recheck every retained parent. RootDirectory resolution does not parse its old pathname.
        if metadata(parent).is_err() {
            close_all(handles, count);
            return Err(UNSAFE);
        }
        match open(
            parent,
            part,
            directory || end != path.len(),
            directory && end == path.len(),
        ) {
            Ok(handle) => {
                handles[count] = handle;
                count += 1;
            }
            Err(code) => {
                close_all(handles, count);
                return Err(code);
            }
        }
        start = end + 1;
    }
    Ok(count)
}
unsafe fn emit_error(code: u32) {
    let mut body = [1u8; 5];
    body[1..].copy_from_slice(&code.to_le_bytes());
    if !frame(body.as_ptr(), 5) {
        ExitProcess(0);
    }
}
unsafe fn fatal(code: u32) -> ! {
    emit_error(code);
    ExitProcess(1)
}
unsafe fn list(handle: Handle, buffer: *mut u8) -> Result<usize, u32> {
    let data = HeapAlloc(GetProcessHeap(), 0, 65536);
    if data.is_null() {
        return Err(8);
    }
    let result = (|| {
        let mut total = 5usize;
        let mut count = 0u32;
        let mut first = true;
        loop {
            if GetFileInformationByHandleEx(handle, if first { 11 } else { 10 }, data.cast(), 65536)
                == 0
            {
                let code = GetLastError();
                if code == 18 {
                    break;
                }
                return Err(code);
            }
            first = false;
            let mut offset = 0usize;
            loop {
                if offset + 104 > 65536 {
                    return Err(UNSAFE);
                }
                let p = data.add(offset);
                let next = core::ptr::read_unaligned(p.cast::<u32>()) as usize;
                let attrs = core::ptr::read_unaligned(p.add(56).cast::<u32>());
                let size = core::ptr::read_unaligned(p.add(60).cast::<u32>()) as usize;
                if size % 2 != 0 || size > 510 || offset + 104 + size > 65536 {
                    return Err(UNSAFE);
                }
                let name = core::slice::from_raw_parts(p.add(104).cast::<u16>(), size / 2);
                if name != [46] && name != [46, 46] {
                    if count >= 20000 || total + 14 + size > LIMIT {
                        return Err(TOO_LARGE);
                    }
                    core::ptr::write_unaligned(buffer.add(total).cast::<u16>(), (size / 2) as u16);
                    total += 2;
                    core::ptr::copy_nonoverlapping(p.add(104), buffer.add(total), size);
                    total += size;
                    core::ptr::write_unaligned(buffer.add(total).cast::<u32>(), attrs);
                    total += 4;
                    core::ptr::copy_nonoverlapping(p.add(40), buffer.add(total), 8);
                    total += 8;
                    count += 1;
                }
                if next == 0 {
                    break;
                }
                if next < 104 || next % 8 != 0 || offset + next >= 65536 {
                    return Err(UNSAFE);
                }
                offset += next;
            }
        }
        *buffer = 0;
        core::ptr::write_unaligned(buffer.add(1).cast::<u32>(), count);
        Ok(total)
    })();
    HeapFree(GetProcessHeap(), 0, data);
    result
}
unsafe fn read(handle: Handle, buffer: *mut u8, max_file: usize) -> Result<usize, u32> {
    let before = metadata(handle)?;
    if before.attrs & 0x10 != 0
        || before.links != 1
        || before.size_high != 0
        || before.size_low as usize > max_file
    {
        return Err(UNSAFE);
    }
    let size = before.size_low as usize;
    let mut total = 0;
    loop {
        let mut got = 0;
        if ReadFile(
            handle,
            buffer.add(17 + total),
            (max_file + 1 - total) as u32,
            &mut got,
            null_mut(),
        ) == 0
        {
            return Err(GetLastError());
        }
        total += got as usize;
        if total > size || total > max_file {
            return Err(TOO_LARGE);
        }
        if got == 0 {
            break;
        }
    }
    let after = metadata(handle)?;
    if total != size
        || after.links != 1
        || after.size_low != before.size_low
        || after.size_high != 0
        || after.volume != before.volume
        || after.id_high != before.id_high
        || after.id_low != before.id_low
        || after.written != before.written
        || after.created != before.created
    {
        return Err(UNSAFE);
    }
    *buffer = 0;
    for (index, value) in [size as u32, before.volume, before.id_high, before.id_low]
        .iter()
        .enumerate()
    {
        core::ptr::write_unaligned(buffer.add(1 + index * 4).cast::<u32>(), *value);
    }
    Ok(17 + size)
}
pub unsafe fn session() -> ! {
    session_profile(MAX_FILE, LIMIT, true)
}
/// Separate binary-document profile; the I/L/R project protocol remains unchanged.
pub unsafe fn document_session() -> ! {
    session_profile(16 * 1024 * 1024, 16 * 1024 * 1024 + 64, false)
}
unsafe fn session_profile(max_file: usize, frame_limit: usize, allow_list: bool) -> ! {
    // Bound even a blocked parent or filesystem call; this is a dedicated one-import process.
    let mut timer = null_mut();
    if CreateTimerQueueTimer(&mut timer, null_mut(), deadline, null_mut(), 120000, 0, 8) == 0 {
        fatal(GetLastError());
    }
    let mut size_bytes = [0u8; 4];
    if !read_exact(input(), size_bytes.as_mut_ptr(), 4) {
        fatal(87);
    }
    let length = u32::from_le_bytes(size_bytes) as usize;
    if length < 3 || length >= MAX_PATH || (allow_list && length == 3) {
        fatal(87);
    }
    let path = HeapAlloc(GetProcessHeap(), 8, MAX_PATH * 2).cast::<u16>();
    let root_name = HeapAlloc(GetProcessHeap(), 8, MAX_PATH * 2).cast::<u16>();
    let buffer = HeapAlloc(GetProcessHeap(), 0, frame_limit);
    if path.is_null() || root_name.is_null() || buffer.is_null() {
        fatal(8);
    }
    if !read_exact(input(), path.cast(), length * 2) {
        fatal(87);
    }
    let path = core::slice::from_raw_parts_mut(path, MAX_PATH);
    if !((65..=90).contains(&path[0]) || (97..=122).contains(&path[0]))
        || path[1] != 58
        || path[2] != 92
    {
        fatal(87);
    }
    let drive = [path[0], 58, 92, 0];
    let drive_type = GetDriveTypeW(drive.as_ptr());
    if drive_type != 2 && drive_type != 3 {
        fatal(UNSAFE);
    }
    let drive_nt = [92, 63, 63, 92, path[0], 58, 92];
    let mut roots = [null_mut(); 128];
    roots[0] = match open(null_mut(), &drive_nt, true, false) {
        Ok(h) => h,
        Err(code) => fatal(code),
    };
    let mut count = 1;
    let mut start = 3;
    for end in 3..=length {
        if length == 3 { break; } // D reads one selected file and never lists the drive root.
        if end != length && path[end] != 92 {
            continue;
        }
        if end == start {
            fatal(UNSAFE);
        }
        if count >= roots.len() || !valid_component(&path[start..end]) {
            fatal(UNSAFE);
        }
        roots[count] = match open(roots[count - 1], &path[start..end], true, end == length) {
            Ok(h) => h,
            Err(code) => fatal(code),
        };
        count += 1;
        start = end + 1;
    }
    let root = roots[count - 1];
    let root_len = match final_name(root, core::slice::from_raw_parts_mut(root_name, MAX_PATH)) {
        Ok(n) => n,
        Err(code) => fatal(code),
    };
    let root_path = core::slice::from_raw_parts(root_name, root_len);
    if !frame([0u8, 1].as_ptr(), 2) {
        ExitProcess(0);
    }
    let mut requests = 0;
    loop {
        requests += 1;
        if requests > 30000 {
            fatal(TOO_LARGE);
        }
        if !read_exact(input(), size_bytes.as_mut_ptr(), 4) {
            ExitProcess(0);
        }
        let length = u32::from_le_bytes(size_bytes) as usize;
        if length < 3 || length > 3 + 2048 {
            fatal(87);
        }
        if !read_exact(input(), buffer, length) {
            ExitProcess(0);
        }
        let opcode = *buffer;
        if !allow_list && opcode != b'R' {
            emit_error(87);
            continue;
        }
        let chars = core::ptr::read_unaligned(buffer.add(1).cast::<u16>()) as usize;
        if length != 3 + chars * 2 || chars >= MAX_PATH {
            emit_error(87);
            continue;
        }
        core::ptr::copy_nonoverlapping(buffer.add(3), path.as_mut_ptr().cast(), chars * 2);
        let mut handles = [null_mut(); 32];
        let opened = match relative(root, &path[..chars], opcode == b'L', &mut handles) {
            Ok(n) => n,
            Err(code) => {
                emit_error(code);
                continue;
            }
        };
        let handle = if opened == 0 {
            root
        } else {
            handles[opened - 1]
        };
        let result = if !contained(handle, root_path) {
            Err(UNSAFE)
        } else {
            match opcode {
                b'L' if allow_list => list(handle, buffer),
                b'R' => read(handle, buffer, max_file),
                _ => Err(87),
            }
        };
        // Metadata mutation is not covered by Windows share flags; reject any observed reparse.
        let safe = roots[..count].iter().all(|h| metadata(*h).is_ok())
            && handles[..opened].iter().all(|h| metadata(*h).is_ok());
        close_all(&mut handles, opened);
        match result {
            Ok(bytes) if safe => {
                if !frame(buffer, bytes) {
                    ExitProcess(0);
                }
            }
            Ok(_) => emit_error(UNSAFE),
            Err(code) => emit_error(code),
        };
    }
}
