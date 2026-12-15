BIN := dist/logician
TMP_BIN := $(BIN).tmp
ENTRY := src/cli/index.ts
BUN ?= $(shell command -v bun 2>/dev/null || printf '%s/.bun/bin/bun' "$$HOME")
INSTALL_BIN ?= $(HOME)/.local/bin/logician

.DEFAULT_GOAL := build

.PHONY: help build binary install dev start clean check typecheck test ci lint lint-fix format format-check eval-smoke eval-live eval-reliability perf-check perf-soak docs

build: binary

binary:
	@test -x "$(BUN)" || { echo "bun is required to build $(BIN)"; exit 1; }
	@cd "$(CURDIR)/../.." && "$(BUN)" install --frozen-lockfile
	@cd "$(CURDIR)/../log-natives" && "$(BUN)" run build:if-needed
	@mkdir -p dist
	@rm -f $(TMP_BIN)
	"$(BUN)" build --target=bun --compile --define 'LOGICIAN_BUILD_REVISION="$(shell git rev-parse HEAD)"' $(ENTRY) --outfile $(TMP_BIN)
	@mkdir -p dist/themes
	@cp -R themes/. dist/themes/
	@mv -f $(TMP_BIN) $(BIN)
	@echo "Built $(abspath $(BIN))"

install: binary
	@mkdir -p "$(dir $(INSTALL_BIN))"
	@ln -sfn "$(abspath $(BIN))" "$(INSTALL_BIN)"
	@test "$$(readlink -f "$(INSTALL_BIN)" 2>/dev/null)" = "$(abspath $(BIN))"
	@echo "Installed $(INSTALL_BIN) -> $(abspath $(BIN))"

dev:
	"$(BUN)" run dev

start:
	"$(BUN)" run start

# Quality, evaluation, and docs commands belong to the workspace root.
help check typecheck test ci lint lint-fix format format-check eval-smoke eval-live eval-reliability perf-check perf-soak docs:
	$(MAKE) -C "$(CURDIR)/../.." $@ BUN="$(BUN)"

clean:
	rm -rf dist
