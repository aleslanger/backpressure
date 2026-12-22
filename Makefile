# Thin wrapper around install.sh and the claude plugin checks.

.PHONY: help install update uninstall check validate test test-runner install-runner

help:
	@printf '%s\n' \
	  'make install    install the mod for the current user' \
	  'make update     pull (git clone only), validate, test and refresh the install' \
	  'make uninstall  remove the mod and its marketplace entry' \
	  'make install-runner  install bp-run for Linux and WSL' \
	  'make test-runner     test bp-run without Docker' \
	  'make check      validate and test' \
	  'make validate   claude plugin validate' \
	  'make test       claude plugin test'

install:
	./install.sh

update:
	./install.sh --update

uninstall:
	./install.sh --uninstall

check: validate test
ifeq ($(shell uname -s),Linux)
check: test-runner
endif

test-runner:
	python3 -B -m unittest discover -s tests

install-runner:
	install -Dm755 bin/bp-run "$(HOME)/.local/bin/bp-run"

validate:
	claude plugin validate .

test:
	claude plugin test .
