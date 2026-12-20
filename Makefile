UV ?= uv

.PHONY: install dev start test lint build check preview

install:
	$(UV) tool install --force .

dev:
	$(UV) sync --extra dev

start:
	$(UV) run logician

test:
	$(UV) run --extra dev pytest -q

lint:
	$(UV) run --extra dev ruff check src tests

build:
	$(UV) build

check: lint test build

preview:
	$(UV) run python scripts/preview.py

.PHONY: snapcompact snapcompact-test
snapcompact:
	cargo build --release --locked --manifest-path src/logician/_snapcompact_native/Cargo.toml --target-dir build/snapcompact-native

snapcompact-test:
	cargo test --locked --manifest-path src/logician/_snapcompact_native/Cargo.toml --target-dir build/snapcompact-native
