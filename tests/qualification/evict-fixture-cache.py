"""Discard only this benchmark's clean synthetic SQLite pages and measure residency."""
import ctypes
import json
import mmap
import os
import sys

fd = os.open(sys.argv[1], os.O_RDONLY)
try:
    size = os.fstat(fd).st_size
    with mmap.mmap(fd, size, access=mmap.ACCESS_COPY) as mapping:
        page_count = (size + mmap.PAGESIZE - 1) // mmap.PAGESIZE
        residency = (ctypes.c_ubyte * page_count)()
        address = ctypes.addressof(ctypes.c_char.from_buffer(mapping))
        libc = ctypes.CDLL(None, use_errno=True)

        def resident_pages():
            if libc.mincore(ctypes.c_void_p(address), ctypes.c_size_t(size), residency):
                raise OSError(ctypes.get_errno(), "mincore failed")
            return sum(bit & 1 for bit in residency)

        before = resident_pages()
        os.fsync(fd)
        os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
        print(json.dumps(dict(pages=page_count, residentBefore=before, residentAfter=resident_pages())))
finally:
    os.close(fd)
