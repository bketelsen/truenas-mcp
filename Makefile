.PHONY: all build install run clean fmt vet lint lint-version-check test test-cover tidy check verify-static verify-template verify check-build-targets ci test-scripts completions manpages release-check snapshot bump help site site-serve

# Build variables
BINARY     := truenas-mcp
MODULE     := truenas-mcp
VERSION    := $(shell git describe --tags --always --dirty 2>/dev/null || echo "dev")
COMMIT     := $(shell git rev-parse --short HEAD 2>/dev/null || echo "none")
BUILD_TIME := $(shell date -u '+%Y-%m-%dT%H:%M:%SZ')
LDFLAGS    := -ldflags "-s -w -X $(MODULE)/version.Version=$(VERSION) -X $(MODULE)/version.Commit=$(COMMIT) -X $(MODULE)/version.Date=$(BUILD_TIME) -X $(MODULE)/version.BuiltBy=make"

# Go commands
GO    := go
GOFMT := gofmt

# Pinned golangci-lint release, read from mise.toml — the single source of
# every tool pin: `mise install` provisions it locally and in CI
# (jdx/mise-action), verified against mise.lock. Bump it there in a dedicated
# commit; never edit this line. Compared against `golangci-lint version
# --short`, which prints the bare "MAJOR.MINOR.PATCH".
GOLANGCI_LINT_VERSION := $(strip $(shell sed -n 's/^golangci-lint = "\(.*\)"/\1/p' mise.toml))
# The Go release this module is built with, from go.mod's go line — the only
# Go pin (mise reads the same line). golangci-lint must be built with a Go on
# this language line (MAJOR.MINOR) or newer, or its embedded gofmt and
# typechecker disagree with the toolchain; a patch release changes neither,
# so the patch is not compared here (core ADR-0043, like frostyard/std and
# frostyard/frostui). The application build and the security scan keep the
# full patch requirement of go.mod. An unreadable go line fails the gate.
GO_VERSION := $(strip $(shell sed -n 's/^go \([0-9][0-9.]*\)[[:space:]]*$$/\1/p' go.mod))
GO_LANGUAGE := $(strip $(shell printf '%s\n' "$(GO_VERSION)" | grep -Ex '[0-9]+\.[0-9]+(\.[0-9]+)?' | cut -d. -f1,2))
GOFILES    := $(shell find . -type f -name '*.go' -not -path "./vendor/*")
# The major version of the Node on PATH (mise.toml pins it), checked by
# make verify-template. ADR-0003 keeps the template gate free of any package
# install, so the scripts run directly.
NODE_MAJOR := $(shell node -p "process.versions.node.split('.')[0]" 2>/dev/null)

all: fmt vet build

## build: Build the truenas-mcp binary into build/
build:
	$(GO) build $(LDFLAGS) -o build/$(BINARY) .

## install: Install truenas-mcp to GOPATH/bin
install:
	$(GO) install $(LDFLAGS) .

## run: Build and run `truenas-mcp serve`
run: build
	./build/$(BINARY) serve

## clean: Remove build artifacts
clean:
	rm -rf build/ dist/ completions/ manpages/ coverage.out coverage.html
	$(GO) clean

## fmt: Format Go source files
fmt:
	$(GOFMT) -s -w $(GOFILES)

## vet: Run go vet
vet:
	$(GO) vet ./...

## lint: Run linter (requires golangci-lint; fails if the mise.toml pin is missing or the installed release differs)
lint:
	@if command -v golangci-lint >/dev/null 2>&1; then \
		$(MAKE) --no-print-directory lint-version-check && \
		golangci-lint run; \
	else \
		echo "golangci-lint $(GOLANGCI_LINT_VERSION) is required for make lint (not installed)"; \
		echo "install with: mise install"; \
		exit 1; \
	fi

## lint-version-check: Fail unless the installed golangci-lint is the mise.toml pin and was built with a Go on go.mod's language line (major.minor) or newer; malformed or unverifiable build metadata fails closed
lint-version-check:
	@test -n "$(GOLANGCI_LINT_VERSION)" || { echo "mise.toml pins no golangci-lint"; exit 1; }
	@test -n "$(GO_LANGUAGE)" || { echo "go.mod has no readable go line (go MAJOR.MINOR.PATCH, the only Go pin; core ADR-0043)"; exit 1; }
	@installed="$$(golangci-lint version --short 2>/dev/null)" || { \
		echo "golangci-lint $(GOLANGCI_LINT_VERSION) is required (not installed; run: mise install)"; exit 1; }; \
	if [ "$$installed" != "$(GOLANGCI_LINT_VERSION)" ]; then \
		echo "expected golangci-lint $(GOLANGCI_LINT_VERSION), found $$installed (run: mise install)"; \
		exit 1; \
	fi; \
	built="$$(golangci-lint version 2>/dev/null | sed -n 's/.*built with go\([0-9.]*\).*/\1/p')"; \
	if ! printf '%s\n' "$$built" | grep -Eq '^[0-9]+\.[0-9]+(\.[0-9]+)?$$'; then \
		echo "golangci-lint $(GOLANGCI_LINT_VERSION) build metadata is malformed or unverifiable (expected \"built with goMAJOR.MINOR[.PATCH]\", found: $${built:-nothing}); refusing to lint"; \
		exit 1; \
	fi; \
	builtlang="$$(printf '%s\n' "$$built" | cut -d. -f1,2)"; \
	if [ "$$(printf '%s\n%s\n' "$(GO_LANGUAGE)" "$$builtlang" | sort -V | head -1)" != "$(GO_LANGUAGE)" ]; then \
		echo "golangci-lint $(GOLANGCI_LINT_VERSION) was built with go$$built, older than go.mod's language line go$(GO_LANGUAGE): bump golangci-lint first"; \
		exit 1; \
	fi

## test: Run tests with the race detector
test:
	$(GO) test -race -count=1 ./...

## test-cover: Run tests with coverage and write coverage.html
test-cover:
	$(GO) test -coverprofile=coverage.out -covermode=atomic ./...
	$(GO) tool cover -html=coverage.out -o coverage.html

## tidy: Tidy and verify go modules
tidy:
	$(GO) mod tidy
	$(GO) mod verify

## check: Developer gate: fmt, then the verify gate's static checks (lint and template included), then race tests
check: fmt verify-static test

## verify-static: The non-mutating static checks inside verify (tidy diff, vet, gofmt -l, exact-pin lint, template gate, build-target parity)
verify-static:
	@echo "==> verify: go.mod is tidy"
	$(GO) mod tidy -diff
	@echo "==> verify: go vet"
	$(GO) vet ./...
	@echo "==> verify: gofmt"
	GOFMT=$(GOFMT) ./scripts/check-gofmt.sh
	@echo "==> verify: gofmt check self-test"
	./scripts/check-gofmt_test.sh
	@echo "==> lint (golangci-lint $(GOLANGCI_LINT_VERSION))"
	$(MAKE) lint-version-check
	golangci-lint run
	@echo "==> verify: template, docs index, risk paths, corrections, vendored copies"
	$(MAKE) verify-template
	@echo "==> verify: the ci cross-builds and the hosted build matrix list the same targets"
	$(MAKE) check-build-targets

## check-build-targets: Fail unless the `ci` recipe's cross-builds and the hosted `build` job's matrix list the same GOOS/GOARCH pairs (needs Node.js 22 or later)
check-build-targets:
	@if [ "$(NODE_MAJOR)" = "" ] || [ "$(NODE_MAJOR)" -lt 22 ]; then echo "FAIL: check-build-targets requires Node.js 22 or later (found: $$(node --version 2>/dev/null || echo missing)); run: mise install"; exit 1; fi
	node scripts/check-build-targets.mjs

## verify-template: Check the agent surfaces, docs index, risk paths, corrections and vendored copies (needs Node.js 22 or later)
verify-template:
	@if ! command -v node >/dev/null 2>&1; then echo "FAIL: verify-template requires Node.js 22 or later (run: mise install)"; exit 1; fi
	@if [ "$(NODE_MAJOR)" = "" ] || [ "$(NODE_MAJOR)" -lt 22 ]; then echo "FAIL: verify-template requires Node.js 22 or later (found: $$(node --version 2>/dev/null || echo missing)); run: mise install"; exit 1; fi
	node scripts/check-template.mjs
	node --test test/*.test.mjs

## verify: Credential-free, non-mutating gate for read-only reviewers (verify-static plus tests)
verify: verify-static
	@echo "==> tests"
	$(GO) test -count=1 ./...

## test-scripts: Run the shell script self-tests
test-scripts:
	./scripts/check-gofmt_test.sh

## ci: Run the credential-free CI gate (the verify target, which includes the build-target parity check, then race tests, cross-builds and the corrections check with BASE)
ci: verify
	@if [ -n "$(BASE)" ]; then node scripts/check-corrections.mjs --base "$(BASE)"; fi
	@echo "==> race detector"
	$(GO) test -race -count=1 ./...
	@echo "==> cross-architecture build"
	GOOS=linux GOARCH=amd64 $(MAKE) build
	GOOS=linux GOARCH=arm64 $(MAKE) build
	GOOS=windows GOARCH=amd64 $(MAKE) build
	GOOS=darwin GOARCH=arm64 $(MAKE) build
	@echo "==> CI gate passed"

## completions: Generate shell completions into completions/ (used by GoReleaser)
completions:
	./scripts/completions.sh

## manpages: Generate the gzipped man page into manpages/ (used by GoReleaser)
manpages:
	./scripts/manpages.sh

## release-check: Validate .goreleaser.yaml (requires goreleaser-pro on PATH)
release-check:
	goreleaser check

## snapshot: Build a local, unpublished release into dist/ (requires goreleaser-pro on PATH)
snapshot:
	goreleaser release --snapshot --clean

## bump: Gate, tag the next semantic version with svu, and push the tag (triggers the release workflow)
bump:
	@$(MAKE) build
	@$(MAKE) test
	@$(MAKE) fmt
	$(MAKE) lint
	@if [ -n "$$(git status --porcelain)" ]; then \
		echo "Working directory is not clean. Please commit or stash changes before bumping version."; \
		exit 1; \
	fi
	@echo "Creating new tag..."
	@version=$$(svu next); \
		git tag -a $$version -m "Version $$version"; \
		echo "Tagged version $$version"; \
		echo "Pushing tag $$version to origin..."; \
		git push origin $$version

# The documentation site (site/), built with pinned ProperDocs and MaterialX
# (frostyard/core ADR-0070, the frostyard-docs-site skill's site.mk). `make ci`
# does not build the site, so a change that does not touch site/ needs no
# Python toolchain.
SITE_VENV := build/site-venv

$(SITE_VENV)/bin/properdocs: site/requirements.txt
	python3 -m venv $(SITE_VENV)
	$(SITE_VENV)/bin/pip install -q --require-hashes -r site/requirements.txt
	touch $@

## site: Build the documentation site in strict mode into site/dist (needs Python 3)
site: $(SITE_VENV)/bin/properdocs
	$(SITE_VENV)/bin/properdocs build --strict -f site/properdocs.yml

## site-serve: Preview the documentation site (127.0.0.1 port 8000, path /truenas-mcp/)
site-serve: $(SITE_VENV)/bin/properdocs
	$(SITE_VENV)/bin/properdocs serve -f site/properdocs.yml

## help: Show this help message
help:
	@echo "Usage: make [target]"
	@echo ""
	@echo "Targets:"
	@sed -n 's/^## //p' $(MAKEFILE_LIST) | column -t -s ':'
