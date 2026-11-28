# Tests

See ../docs/TESTING.md for what each test checks, how to run it and the
expected results. `fixtures/crash.app` is a tiny app that executes an
undefined instruction (the fault path). `refs/` and `cpu_cases.json` are made by
tools/make_refs.py and tools/fuzz_gen.py and are not kept in git.
