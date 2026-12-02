# Host unit tests for the pure firmware logic in src/core (no ESP-IDF build
# needed, only cJSON, taken from the ESP-IDF 5.x package PlatformIO installs).
#
#   make            build and run the tests
#   make clean
#
# Set CJSON_DIR if cJSON lives elsewhere (any cJSON >= 1.7 works).

CXX ?= g++
CC ?= gcc
CJSON_DIR ?= $(firstword $(wildcard $(HOME)/.platformio/packages/framework-espidf*/components/json/cJSON))
CORE := ../src/core

CXXFLAGS := -std=c++17 -O1 -g -Wall -Wextra -Werror -I$(CORE) -I$(CJSON_DIR) -fsanitize=address,undefined
CFLAGS := -O1 -g -I$(CJSON_DIR) -fsanitize=address,undefined
LDFLAGS := -fsanitize=address,undefined

CORE_SRCS := $(wildcard $(CORE)/*.cpp)
OBJS := $(patsubst $(CORE)/%.cpp,build/core_%.o,$(CORE_SRCS)) build/tests.o build/cJSON.o

.PHONY: all test clean
all: test

ifeq ($(CJSON_DIR),)
$(error cJSON not found: run `pio run -e esp32dev` once or set CJSON_DIR)
endif

build:
	mkdir -p build

build/core_%.o: $(CORE)/%.cpp $(wildcard $(CORE)/*.hpp) | build
	$(CXX) $(CXXFLAGS) -c $< -o $@

build/tests.o: tests.cpp $(wildcard $(CORE)/*.hpp) | build
	$(CXX) $(CXXFLAGS) -c $< -o $@

build/cJSON.o: $(CJSON_DIR)/cJSON.c | build
	$(CC) $(CFLAGS) -c $< -o $@

build/tests: $(OBJS)
	$(CXX) $(LDFLAGS) $^ -o $@

# Unit tests, then a cross-check of config_hash against the Python reference
# implementation in config_hash.py (the backend uses the same algorithm).
test: build/tests
	./build/tests
	@for f in fixtures/*.json; do \
	  a=$$(./build/tests --hash $$f); b=$$(python3 config_hash.py $$f); \
	  if [ "$$a" != "$$b" ]; then echo "config_hash mismatch for $$f: $$a vs $$b"; exit 1; fi; \
	  echo "config_hash matches Python: $$f $$a"; \
	done

clean:
	rm -rf build
