//go:build !windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

// ethps runs the release folder's setup the way a double-click on "Install ETHPS" would (in a terminal
// window, so its messages can be read), or the installed copy's `ethps <command>`.
func ethps(dir string, setup bool, command string) error {
	var cmd *exec.Cmd
	switch {
	case setup && runtime.GOOS == "darwin":
		cmd = exec.Command("open", "-a", "Terminal", filepath.Join(dir, "Install ETHPS.command"))
	case setup:
		cmd = exec.Command("sh", filepath.Join(dir, "Install ETHPS.sh"))
	default:
		cmd = exec.Command(filepath.Join(dir, "ethps"), command)
	}
	cmd.Dir = dir
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	// Wait: the AppImage's files exist only while this program runs (setup itself runs from a copy, but
	// the terminal it opens is started from here).
	err := cmd.Run()
	if err != nil && setup && runtime.GOOS != "darwin" {
		// Without a terminal window its messages went nowhere: say where to see them.
		return fmt.Errorf("setup stopped before it finished. To see why, open a terminal and run:\n\nsh \"%s\"", filepath.Join(dir, "Install ETHPS.sh"))
	}
	if err != nil {
		return fmt.Errorf("ETHPS could not start (%v). Run it again, or open a terminal and run: \"%s\" %s", err, filepath.Join(dir, "ethps"), command)
	}
	return nil
}

func fail(text string) {
	fmt.Fprintln(os.Stderr, "ETHPS: "+text)
	if runtime.GOOS == "darwin" {
		script := `display dialog "` + strings.ReplaceAll(strings.ReplaceAll(text, `\`, `\\`), `"`, `\"`) + `" with title "ETHPS" buttons {"OK"} with icon stop`
		_ = exec.Command("osascript", "-e", script).Run()
		return
	}
	for _, c := range [][]string{{"notify-send", "-u", "critical", "ETHPS", text}, {"zenity", "--error", "--title=ETHPS", "--text=" + text}} {
		if exec.Command(c[0], c[1:]...).Run() == nil {
			return
		}
	}
}
