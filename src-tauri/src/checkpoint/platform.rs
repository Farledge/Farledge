//! Operating system differences used by checkpoints.

use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::Path;

/// Open a file for reading without following a symlink or blocking on a pipe
/// that replaced it since it was scanned.
pub fn open_source(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        // Only links: other reparse points, such as cloud files, must be read
        // through to get their contents.
        if fs::symlink_metadata(path)?.file_type().is_symlink() {
            options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        }
    }
    options.open(path)
}

/// Create a new file that only the current user can read.
pub fn create_private_file(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

/// Create a directory that only the current user can open. On Windows the app
/// data folder is already private to the user.
pub fn create_private_dir(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Whether reading this entry would download it from a cloud service.
pub fn is_online_only(meta: &fs::Metadata) -> bool {
    #[cfg(target_os = "macos")]
    {
        use std::os::macos::fs::MetadataExt;
        const SF_DATALESS: u32 = 0x4000_0000;
        meta.st_flags() & SF_DATALESS != 0
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const OFFLINE: u32 = 0x1000;
        const RECALL_ON_OPEN: u32 = 0x0004_0000;
        const RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;
        meta.file_attributes() & (OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS) != 0
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = meta;
        false
    }
}

pub struct DiskSpace {
    pub total: u64,
    pub available: u64,
}

#[cfg(unix)]
pub fn disk_space(dir: &Path) -> io::Result<DiskSpace> {
    use std::os::unix::ffi::OsStrExt;
    let raw = std::ffi::CString::new(dir.as_os_str().as_bytes())?;
    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: `raw` is NUL-terminated and `stat` is only read after success.
    let stat = unsafe {
        if libc::statvfs(raw.as_ptr(), stat.as_mut_ptr()) != 0 {
            return Err(io::Error::last_os_error());
        }
        stat.assume_init()
    };
    // Field widths differ between platforms.
    #[allow(clippy::unnecessary_cast)]
    let (unit, total, available) = (
        stat.f_frsize as u64,
        stat.f_blocks as u64,
        stat.f_bavail as u64,
    );
    Ok(DiskSpace {
        total: total.saturating_mul(unit),
        available: available.saturating_mul(unit),
    })
}

#[cfg(windows)]
pub fn disk_space(dir: &Path) -> io::Result<DiskSpace> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetDiskFreeSpaceExW(
            directory: *const u16,
            available: *mut u64,
            total: *mut u64,
            total_free: *mut u64,
        ) -> i32;
    }
    let raw: Vec<u16> = dir.as_os_str().encode_wide().chain(Some(0)).collect();
    let (mut available, mut total) = (0u64, 0u64);
    // SAFETY: `raw` is NUL-terminated, the outputs are valid, and the last
    // argument is optional.
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            raw.as_ptr(),
            &mut available,
            &mut total,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(DiskSpace { total, available })
}

/// True for "disk full" and "quota exceeded".
pub fn is_out_of_space(err: &io::Error) -> bool {
    #[cfg(unix)]
    let codes = [libc::ENOSPC, libc::EDQUOT];
    #[cfg(windows)]
    let codes = [39, 112]; // ERROR_HANDLE_DISK_FULL, ERROR_DISK_FULL
    err.raw_os_error().is_some_and(|code| codes.contains(&code))
}

/// Push one blob towards the disk. Linux does this for all blobs at once in
/// `sync_blobs`; on macOS the manifest's full sync flushes the drive cache.
pub fn sync_blob(file: &File) -> io::Result<()> {
    #[cfg(target_os = "linux")]
    {
        let _ = file;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "linux")))]
    {
        use std::os::fd::AsRawFd;
        // SAFETY: the descriptor is open for the duration of the call.
        if unsafe { libc::fsync(file.as_raw_fd()) } == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }
    #[cfg(windows)]
    file.sync_all()
}

/// Make the blobs below `dir` durable before a manifest refers to them.
pub fn sync_blobs(dir: &Path) -> io::Result<()> {
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsRawFd;
        let handle = File::open(dir)?;
        // SAFETY: the descriptor is open for the duration of the call.
        if unsafe { libc::syncfs(handle.as_raw_fd()) } != 0 {
            return Err(io::Error::last_os_error());
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = dir;
    Ok(())
}

/// Make a rename inside `dir` durable.
pub fn sync_dir(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

/// Held while a project's checkpoints are being changed. Released on drop, and
/// by the OS if the app crashes.
pub struct ProjectLock(#[allow(dead_code)] File);

/// Returns `None` when another window or app instance holds the lock.
pub fn try_lock(path: &Path) -> io::Result<Option<ProjectLock>> {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        use std::os::unix::fs::OpenOptionsExt;
        let file = options.mode(0o600).open(path)?;
        // SAFETY: the descriptor is open for the duration of the call.
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            return Ok(Some(ProjectLock(file)));
        }
        let err = io::Error::last_os_error();
        if err.kind() == io::ErrorKind::WouldBlock {
            Ok(None)
        } else {
            Err(err)
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const ERROR_SHARING_VIOLATION: i32 = 32;
        match options.share_mode(0).open(path) {
            Ok(file) => Ok(Some(ProjectLock(file))),
            Err(err) if err.raw_os_error() == Some(ERROR_SHARING_VIOLATION) => Ok(None),
            Err(err) => Err(err),
        }
    }
}

/// Whether the system reports every change below `dir`, or says so when it
/// lost some. Network drives do not report what other computers change.
#[cfg(target_os = "linux")]
pub fn reports_changes(dir: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    const WITHOUT_REPORTS: [u32; 9] = [
        0x6969,      // NFS
        0x517B,      // SMB
        0xFF53_4D42, // CIFS
        0xFE53_4D42, // SMB 2
        0x6573_5546, // FUSE, e.g. sshfs
        0x0102_1997, // 9p, e.g. Windows drives in WSL
        0x00C3_6400, // Ceph
        0x5346_414F, // AFS
        0x786F_4256, // VirtualBox shared folders
    ];
    let Ok(raw) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else {
        return false;
    };
    let mut stat = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: `raw` is NUL-terminated and `stat` is only read after success.
    unsafe {
        libc::statfs(raw.as_ptr(), stat.as_mut_ptr()) == 0
            && !WITHOUT_REPORTS.contains(&(stat.assume_init().f_type as u32))
    }
}

#[cfg(target_os = "macos")]
pub fn reports_changes(dir: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(raw) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else {
        return false;
    };
    let mut stat = std::mem::MaybeUninit::<libc::statfs>::uninit();
    // SAFETY: `raw` is NUL-terminated and `stat` is only read after success.
    unsafe {
        libc::statfs(raw.as_ptr(), stat.as_mut_ptr()) == 0
            && stat.assume_init().f_flags & libc::MNT_LOCAL as u32 != 0
    }
}

/// `notify` 8 does not tell when Windows lost events; version 9 does.
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn reports_changes(_dir: &Path) -> bool {
    false
}
