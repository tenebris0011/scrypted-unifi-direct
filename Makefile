# Docker helpers. Override the compose command if needed, e.g.
#   make build COMPOSE="podman compose"
COMPOSE ?= docker compose
DOCKER  ?= docker
IMAGE   ?= unifi-direct:latest
LABEL   := org.opencontainers.image.title=unifi-direct

.PHONY: help build rebuild clean up down logs prune check-config

help:
	@echo "make build    build the latest image and start the container"
	@echo "make rebuild  stop the container, rebuild the image, start again"
	@echo "make clean    stop and remove the container, image and old builds"
	@echo "make logs     follow the container log"
	@echo "Camera settings and state in config/ are never deleted."

## Build the latest image, (re)start compose, remove superseded builds.
build: check-config
	$(COMPOSE) build --pull
	$(COMPOSE) up -d
	@$(MAKE) --no-print-directory prune

## Full cycle: compose down, build, compose up.
rebuild: check-config
	$(COMPOSE) down --remove-orphans
	$(COMPOSE) build --pull
	$(COMPOSE) up -d
	@$(MAKE) --no-print-directory prune

## Tear everything down: container, network, this image and its old builds.
## Keeps config/ (config.json, camera settings, zones, TLS identity).
clean:
	-$(COMPOSE) down --remove-orphans --rmi local
	-$(DOCKER) image rm -f $(IMAGE) 2>/dev/null
	@$(MAKE) --no-print-directory prune

up: check-config
	$(COMPOSE) up -d

down:
	$(COMPOSE) down --remove-orphans

logs:
	$(COMPOSE) logs -f --tail=200

## Remove dangling (superseded) builds of this image only (matched by the
## label set in the Dockerfile), never other images.
prune:
	-$(DOCKER) image prune -f --filter "label=$(LABEL)"

check-config:
	@test -f config/config.json || { \
		echo "config/config.json not found. Create it first:"; \
		echo "  mkdir -p config && cp config.example.json config/config.json"; \
		exit 1; }
