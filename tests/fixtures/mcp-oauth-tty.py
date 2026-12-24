"""Run the real CLI with a PTY, independent of the parent's stdin terminal."""
import errno
import os
import pty
import signal
import subprocess
import sys

master, slave = pty.openpty()
with subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave) as child:
    os.close(slave)
    signal.signal(signal.SIGTERM, lambda *_: child.kill())
    try:
        while True:
            try:
                chunk = os.read(master, 4096)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                break
            if not chunk:
                break
            sys.stdout.buffer.write(chunk)
            sys.stdout.buffer.flush()
    finally:
        os.close(master)
        if child.poll() is None:
            child.wait(timeout=2)
    sys.exit(child.returncode)
