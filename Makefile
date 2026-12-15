# Workspace commands for the Logician harness, CLI, TUI, and native addon.
.DEFAULT_GOAL := build

APP := packages/logician
BUN ?= $(shell command -v bun 2>/dev/null || printf '%s/.bun/bin/bun' "$$HOME")

.PHONY: help build binary install dev start clean check typecheck test ci lint lint-fix format format-check eval-smoke eval-live eval-reliability perf-check perf-soak docs

help:
	@printf '%s\n' \
	  'build / binary      Build the native addon and Logician executable' \
	  'install             Build and symlink into ~/.local/bin (override INSTALL_BIN)' \
	  'dev / start         Run Logician from source' \
	  'check / typecheck   Type-check all workspace packages' \
	  'test / ci           Run tests or the full workspace quality suite' \
	  'lint / lint-fix     Check or fix workspace lint and formatting' \
	  'format / format-check  Write or check workspace formatting' \
	  'eval-smoke          Run offline scripted harness checks' \
	  'eval-live           Run baseline tasks against the configured model' \
	  'eval-reliability    Run multi-file and conversation tasks, three trials each' \
	  'perf-check          Check offline import performance budgets' \
	  'perf-soak           Run the offline 120-turn performance gate' \
	  'docs                Build the documentation site' \
	  'clean               Remove the application build output'

build binary install dev start clean:
	$(MAKE) -C $(APP) $@ BUN="$(BUN)"

check typecheck:
	"$(BUN)" run typecheck

test ci lint format:
	"$(BUN)" run $@

lint-fix:
	"$(BUN)" run lint:fix

format-check:
	"$(BUN)" run format:check

eval-smoke:
	"$(BUN)" run eval:smoke

eval-live:
	"$(BUN)" run eval:live

eval-reliability:
	"$(BUN)" run eval:reliability

perf-check:
	"$(BUN)" run perf:check

perf-soak:
	"$(BUN)" run perf:soak

docs:
	cd docs && "$(BUN)" run build
