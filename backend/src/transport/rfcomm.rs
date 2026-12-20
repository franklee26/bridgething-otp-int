#[cfg(target_os = "linux")]
pub use linux::connect;

#[cfg(not(target_os = "linux"))]
pub async fn connect(
    _: &str,
    _: &str,
) -> Result<Box<dyn super::ObdTransport>, super::TransportError> {
    Err(super::TransportError::Unsupported)
}

#[cfg(target_os = "linux")]
mod linux {
    use std::io;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::time::Duration;

    use async_trait::async_trait;
    use tokio::io::{Interest, unix::AsyncFd};
    use tokio::time::timeout;

    use crate::protocol::TransportKind;
    use crate::transport::{
        ObdTransport, ResponseBuffer, TransportError, TransportMeta, ble, parse_mac,
    };

    const BTPROTO_RFCOMM: libc::c_int = 3;

    #[repr(C)]
    struct SockAddrRc {
        family: libc::sa_family_t,
        address: [u8; 6],
        channel: u8,
        padding: u8,
    }

    impl SockAddrRc {
        fn new(mac: &str, channel: u8) -> Result<Self, TransportError> {
            let mut address = parse_mac(mac)?;
            address.reverse(); // Linux bdaddr_t is least significant octet first.
            Ok(Self {
                family: libc::AF_BLUETOOTH as libc::sa_family_t,
                address,
                channel,
                padding: 0,
            })
        }
    }

    struct Rfcomm {
        socket: AsyncFd<OwnedFd>,
        buffer: ResponseBuffer,
        connected: bool,
        mac: String,
    }

    pub async fn connect(
        adapter: &str,
        mac: &str,
    ) -> Result<Box<dyn ObdTransport>, TransportError> {
        let addr = SockAddrRc::new(mac, 1)?;
        let local = SockAddrRc::new(&ble::adapter_address(adapter).await?, 0)?;
        // SAFETY: a successful socket() returns a fresh descriptor; OwnedFd handles all exits.
        let fd = unsafe {
            let raw = libc::socket(
                libc::AF_BLUETOOTH,
                libc::SOCK_STREAM | libc::SOCK_NONBLOCK | libc::SOCK_CLOEXEC,
                BTPROTO_RFCOMM,
            );
            if raw < 0 {
                return Err(io::Error::last_os_error().into());
            }
            OwnedFd::from_raw_fd(raw)
        };
        // SAFETY: local and addr match Linux sockaddr_rc and outlive both syscalls.
        let rc = unsafe {
            if libc::bind(
                fd.as_raw_fd(),
                std::ptr::from_ref(&local).cast(),
                size_of::<SockAddrRc>() as libc::socklen_t,
            ) < 0
            {
                return Err(io::Error::last_os_error().into());
            }
            libc::connect(
                fd.as_raw_fd(),
                std::ptr::from_ref(&addr).cast(),
                size_of::<SockAddrRc>() as libc::socklen_t,
            )
        };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() != Some(libc::EINPROGRESS) {
                return Err(err.into());
            }
        }
        // SAFETY: this unique nonblocking socket is never replaced, closed or
        // registered elsewhere while AsyncFd owns it.
        let socket = unsafe { AsyncFd::register(fd) }.map_err(io::Error::other)?;
        if rc < 0 {
            let _ready = timeout(Duration::from_secs(10), socket.writable())
                .await
                .map_err(|_| TransportError::Timeout("RFCOMM connection"))??;
            let mut error: libc::c_int = 0;
            let mut len = size_of::<libc::c_int>() as libc::socklen_t;
            // SAFETY: SO_ERROR writes one c_int into the provided buffer.
            let result = unsafe {
                libc::getsockopt(
                    socket.as_raw_fd(),
                    libc::SOL_SOCKET,
                    libc::SO_ERROR,
                    std::ptr::from_mut(&mut error).cast(),
                    &mut len,
                )
            };
            if result < 0 {
                return Err(io::Error::last_os_error().into());
            }
            if error != 0 {
                return Err(io::Error::from_raw_os_error(error).into());
            }
        }
        Ok(Box::new(Rfcomm {
            socket,
            buffer: ResponseBuffer::default(),
            connected: true,
            mac: mac.into(),
        }))
    }

    fn written_or_read(n: libc::ssize_t) -> io::Result<usize> {
        if n < 0 {
            Err(io::Error::last_os_error())
        } else if n == 0 {
            Err(io::ErrorKind::UnexpectedEof.into())
        } else {
            Ok(n as usize)
        }
    }

    impl Rfcomm {
        async fn exchange(&mut self, cmd: &str) -> Result<String, TransportError> {
            let line = format!("{cmd}\r");
            let mut remaining = line.as_bytes();
            while !remaining.is_empty() {
                let n = self
                    .socket
                    .async_io(Interest::WRITABLE, |fd| {
                        // SAFETY: remaining is valid for the duration of send().
                        written_or_read(unsafe {
                            libc::send(
                                fd.as_raw_fd(),
                                remaining.as_ptr().cast(),
                                remaining.len(),
                                libc::MSG_NOSIGNAL,
                            )
                        })
                    })
                    .await?;
                remaining = &remaining[n..];
            }
            let mut chunk = [0; 512];
            loop {
                let n = self
                    .socket
                    .async_io(Interest::READABLE, |fd| {
                        // SAFETY: recv() can only write up to chunk.len() bytes.
                        written_or_read(unsafe {
                            libc::recv(fd.as_raw_fd(), chunk.as_mut_ptr().cast(), chunk.len(), 0)
                        })
                    })
                    .await?;
                if let Some(response) = self.buffer.push(&chunk[..n])? {
                    return Ok(response);
                }
            }
        }
    }

    #[async_trait]
    impl ObdTransport for Rfcomm {
        async fn send_command(
            &mut self,
            cmd: &str,
            duration: Duration,
        ) -> Result<String, TransportError> {
            let result = timeout(duration, self.exchange(cmd))
                .await
                .unwrap_or(Err(TransportError::Timeout("RFCOMM response")));
            self.connected = result.is_ok();
            result
        }

        fn meta(&self) -> TransportMeta {
            TransportMeta {
                transport: TransportKind::RfcommSpp,
                mac: Some(self.mac.clone()),
                name: None,
                service_uuid: None,
            }
        }

        fn is_connected(&self) -> bool {
            self.connected
        }

        fn partial_response(&self) -> &[u8] {
            &self.buffer.0
        }
    }
}
