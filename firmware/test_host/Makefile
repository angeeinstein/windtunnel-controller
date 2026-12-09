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
$(error cJSON not found: run `pio run -e esp32` once or set CJSON_DIR)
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
	@# The simulated nodes report their chip's pins as the firmware does (backend/windtunnel/sim).
	@for chip in esp32 esp32s3; do \
	  ./build/tests --pins $$chip | python3 -c "import json,sys; sys.exit(json.load(sys.stdin) != json.load(open('../../backend/windtunnel/sim/pins_$$chip.json')))" \
	    || { echo "backend/windtunnel/sim/pins_$$chip.json differs from the firmware: ./build/tests --pins $$chip > it"; exit 1; }; \
	  echo "sim/pins_$$chip.json matches the firmware"; \
	done
	@# ... and offer the firmware's driver catalogue, byte for byte (its hash is the firmware's).
	@./build/tests --catalog | head -n 1 | cmp -s - ../../backend/windtunnel/sim/catalog.json \
	  || { echo "backend/windtunnel/sim/catalog.json differs from the firmware: ./build/tests --catalog | head -n 1 > it"; exit 1; }
	@echo "sim/catalog.json matches the firmware"

clean:
	rm -rf build
