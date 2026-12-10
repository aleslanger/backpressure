# Thin wrapper around install.sh and the claude plugin checks.

.PHONY: help install update uninstall check validate test

help:
	@printf '%s\n' \
	  'make install    install the mod for the current user' \
	  'make update     pull (git clone only), validate, test and refresh the install' \
	  'make uninstall  remove the mod and its marketplace entry' \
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

validate:
	claude plugin validate .

test:
	claude plugin test .
