NODE ?= node

.PHONY: ci validate test
ci: validate test

validate:
	$(NODE) scripts/sync.ts --check

test:
	$(NODE) --test 'tests/*.test.ts'
	python3 -m unittest discover -s tests
