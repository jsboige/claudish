#!/usr/bin/env python3
"""kernel-env-launcher.py — start ipykernel with a secret lifted from the user environment.

Why: a kernelspec's `kernel.json` is a plain file that gets copied, synced to a
drive or swept into a backup; a secret written in its `env` block leaks with the
file. This launcher keeps the secret out of the file: `kernel.json` names the
variable, and the launcher reads its value at kernel start — the kernel may be
created long after the user environment changed, so the value is read now, not
inherited from whoever started the server.

Sources, in order: the process environment, then (on Windows) the user
environment stored in `HKCU\\Environment`. A declared variable with no value
anywhere refuses to start with exit 3 and names itself on stderr — a missing
secret is a visible failure, never a kernel that silently runs without it.
Values are never printed, never logged and never written back.

Usage in `kernel.json` (`argv`):

    [python.exe, "-Xfrozen_modules=off", "<this file>",
     "--env-var", "LOCAL_LLM_API_KEY",
     "--", "-f", "{connection_file}"]

Everything after `--` is passed unchanged to `-m ipykernel_launcher`.

Installation: copy this file next to the kernelspec that uses it (the
`kernel.json` directory under the Jupyter kernels path), and point `kernel.json`
at that installed copy. The kernelspec then travels with its launcher.

That installed copy does NOT follow fixes made in this repository: the copy in
the kernelspec directory is the one that runs. Recopy it after every change to
this script — otherwise the kernelspec keeps executing the older behaviour.
"""

import os
import subprocess
import sys

EXIT_MISSING = 3


def user_env(name):
    """Value of a variable in the Windows user environment, or None.

    Reads HKEY_CURRENT_USER\\Environment directly: a kernel started by a server
    launched hours ago does not inherit variables set since, and a kernelspec
    cannot either. Returns None on any other platform, or when the key or the
    value is absent.
    """
    if sys.platform != "win32":
        return None
    try:
        import winreg
    except ImportError:  # pragma: no cover - win32 always ships winreg
        return None
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as key:
            for index in range(4096):
                try:
                    found, value, _kind = winreg.EnumValue(key, index)
                except OSError:
                    return None
                if found == name and isinstance(value, str) and value:
                    return value
    except OSError:
        return None
    return None


def resolve(names, reader=user_env, environ=None):
    """Return {name: value} for the names found, and the list of missing ones.

    The process environment wins over the user environment: an explicit export
    is a deliberate override, the registry is the resting place.
    """
    env = os.environ if environ is None else environ
    found, missing = {}, []
    for name in names:
        value = env.get(name) or reader(name)
        if value:
            found[name] = value
        else:
            missing.append(name)
    return found, missing


def parse_args(argv):
    """Split `--env-var NAME` options (repeatable) from the kernel arguments."""
    names, rest, index = [], [], 0
    while index < len(argv):
        token = argv[index]
        if token == "--env-var":
            if index + 1 >= len(argv):
                raise SystemExit("kernel-env-launcher: --env-var needs a NAME")
            names.append(argv[index + 1])
            index += 2
        elif token == "--":
            rest.extend(argv[index + 1:])
            break
        else:
            rest.append(token)
            index += 1
    return names, rest


def main(argv, reader=user_env, environ=None, runner=None):
    names, rest = parse_args(argv)
    found, missing = resolve(names, reader=reader, environ=environ)
    if missing:
        sys.stderr.write(
            "kernel-env-launcher: missing value for "
            + ", ".join(missing)
            + " (process and user environment)\n")
        return EXIT_MISSING
    env = dict(os.environ if environ is None else environ)
    env.update(found)
    command = [sys.executable, "-Xfrozen_modules=off", "-m", "ipykernel_launcher"] + rest
    if runner is None:
        return subprocess.call(command, env=env)
    return runner(command, env)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
