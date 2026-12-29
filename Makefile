UUID := daily-canvas@gcaton.github.com
EXT_DIR := $(HOME)/.local/share/gnome-shell/extensions/$(UUID)
SRC := metadata.json extension.js prefs.js
SCHEMA := schemas/org.gnome.shell.extensions.daily-canvas.gschema.xml
SOURCES_DIR := sources
LIB_DIR := lib

.PHONY: all schemas install reinstall uninstall enable disable logs pack smoke

all: schemas

schemas: schemas/gschemas.compiled

schemas/gschemas.compiled: $(SCHEMA)
	glib-compile-schemas schemas/

install: schemas
	mkdir -p "$(EXT_DIR)/schemas" "$(EXT_DIR)/icons" "$(EXT_DIR)/$(SOURCES_DIR)" "$(EXT_DIR)/$(LIB_DIR)"
	cp $(SRC) "$(EXT_DIR)/"
	cp icons/*.svg "$(EXT_DIR)/icons/"
	cp $(SCHEMA) "$(EXT_DIR)/schemas/"
	cp schemas/gschemas.compiled "$(EXT_DIR)/schemas/"
	cp $(SOURCES_DIR)/*.js "$(EXT_DIR)/$(SOURCES_DIR)/"
	cp $(LIB_DIR)/*.js "$(EXT_DIR)/$(LIB_DIR)/"

reinstall: uninstall install

uninstall:
	rm -rf "$(EXT_DIR)"

enable:
	gnome-extensions enable $(UUID)

disable:
	gnome-extensions disable $(UUID)

logs:
	journalctl -f -o cat /usr/bin/gnome-shell

pack: schemas
	gnome-extensions pack --force \
		--extra-source=icons \
		--extra-source=$(SOURCES_DIR) \
		--extra-source=$(LIB_DIR) \
		--schema=$(SCHEMA) \
		.

# Exercise the extension in an isolated headless gnome-shell.
smoke: schemas
	./tests/smoke.sh
