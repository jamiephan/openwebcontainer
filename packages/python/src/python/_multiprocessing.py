"""The semaphore behind multiprocessing.Value, Lock, … for a program that is its only process."""


class SemLock:
    SEM_VALUE_MAX = 2**31 - 1
    handle = 0

    def __init__(self, kind, value, maxvalue, name, unlink):
        self.kind = kind  # 0: recursive mutex, 1: semaphore
        self.maxvalue = maxvalue
        self.name = None  # nothing to clean up at exit
        self._value = value
        self._held = 0

    def acquire(self, block=True, timeout=None):
        if self.kind == 0 and self._held:
            self._held += 1
            return True
        if self._value == 0:
            if not block or timeout is not None:
                return False
            raise RuntimeError("deadlock: nothing else can release this lock")
        self._value -= 1
        self._held += 1
        return True

    def release(self):
        if self.kind == 0:
            if not self._held:
                raise AssertionError("attempt to release recursive lock not owned by thread")
            self._held -= 1
            if self._held:
                return
        elif self._value >= self.maxvalue:
            raise ValueError("semaphore or lock released too many times")
        else:
            self._held -= 1
        self._value += 1

    def __enter__(self):
        return self.acquire()

    def __exit__(self, *exc):
        self.release()

    def _count(self):
        return self._held

    def _is_mine(self):
        return self._held > 0

    def _get_value(self):
        return self._value

    def _is_zero(self):
        return self._value == 0

    def _after_fork(self):
        pass


def sem_unlink(name):
    pass
