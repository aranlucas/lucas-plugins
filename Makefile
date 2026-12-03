PYTHON ?= python3

.PHONY: ci validate test
ci: validate test

validate:
	$(PYTHON) scripts/sync.py --check

test:
	$(PYTHON) -m unittest discover --start-directory tests --pattern 'test_*.py'
