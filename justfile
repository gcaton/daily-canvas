uuid := "bing-wallpaper@gcaton.local"

# Reinstall the extension and toggle it so the shell picks up changes (Wayland-friendly).
update:
    gnome-extensions disable {{uuid}} || true
    make uninstall
    make install
    glib-compile-schemas ~/.local/share/gnome-shell/extensions/{{uuid}}/schemas/
    gnome-extensions enable {{uuid}}
    gnome-extensions info {{uuid}} | grep -E "(Enabled|State)"

# Run the GNOME extension reviewer (shexli) against a packed .shell-extension.zip in a local venv.
review:
    make pack
    test -d venv || python3 -m virtualenv venv || python3 -m venv venv
    . venv/bin/activate && pip install -U shexli && shexli {{uuid}}.shell-extension.zip
