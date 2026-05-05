uuid := "daily-canvas@gcaton.github.com"

# Reinstall the extension and toggle it so the shell picks up changes
# (Wayland-friendly). The `enable` step is tolerated because gnome-shell
# can only enable UUIDs it scanned at session start; on a fresh-UUID
# install the user has to log out and back in once before enable works.
update:
    gnome-extensions disable {{uuid}} || true
    make uninstall
    make install
    glib-compile-schemas ~/.local/share/gnome-shell/extensions/{{uuid}}/schemas/
    @if gnome-extensions list 2>/dev/null | grep -qx {{uuid}}; then \
        gnome-extensions enable {{uuid}}; \
        gnome-extensions info {{uuid}} | grep -E "(Enabled|State)"; \
    else \
        echo; \
        echo "Extension installed at ~/.local/share/gnome-shell/extensions/{{uuid}}/"; \
        echo "but gnome-shell has not yet discovered this UUID."; \
        echo "Log out and back in (Wayland), then run: gnome-extensions enable {{uuid}}"; \
    fi

# Run the GNOME extension reviewer (shexli) against a packed .shell-extension.zip in a local venv.
review:
    make pack
    test -d venv || python3 -m virtualenv venv || python3 -m venv venv
    . venv/bin/activate && pip install -U shexli && shexli {{uuid}}.shell-extension.zip

# Prepare a release artifact: clean tree check, recompile schemas, pack, and run shexli.
release: review
    @test -z "$(git status --porcelain)" || (echo "ERROR: working tree has uncommitted changes" >&2; exit 1)
    @echo
    @echo "Artifact: {{uuid}}.shell-extension.zip"
    @unzip -l {{uuid}}.shell-extension.zip
    @echo
    @echo "Version: $$(python3 -c 'import json; print(json.load(open(\"metadata.json\"))[\"version\"])')"
    @echo "Shell:   $$(python3 -c 'import json; print(json.load(open(\"metadata.json\"))[\"shell-version\"])')"
    @echo
    @echo "Next: upload {{uuid}}.shell-extension.zip to https://extensions.gnome.org/upload/"
