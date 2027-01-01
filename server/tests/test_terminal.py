"""웹 터미널 pty 쓰기. 실행: cd server && uv run python -m unittest tests.test_terminal"""

import asyncio
import os
import tty
import unittest

from cardinal_server.terminal import _write_all


class WriteAllTest(unittest.IsolatedAsyncioTestCase):
    async def test_large_input_is_not_truncated(self):
        master, slave = os.openpty()
        self.addCleanup(os.close, master)
        self.addCleanup(os.close, slave)
        tty.setraw(slave)
        os.set_blocking(master, False)
        data = "가나다 paste\r".encode() * 5000  # pty 버퍼(수 KB)보다 훨씬 큼

        def read_all() -> bytes:
            got = b""
            while len(got) < len(data):
                got += os.read(slave, 65536)
            return got

        reader = asyncio.create_task(asyncio.to_thread(read_all))
        await asyncio.wait_for(_write_all(master, data), 10)
        self.assertEqual(await asyncio.wait_for(reader, 10), data)


if __name__ == "__main__":
    unittest.main()
