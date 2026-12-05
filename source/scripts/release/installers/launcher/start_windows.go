package main

import (
	"os/exec"
	"path/filepath"
	"syscall"
	"unsafe"
)

const createNoWindow = 0x08000000

// ethps starts the release folder's setup in its own console window (it prints its progress there,
// like a double-clicked Install ETHPS.cmd), or `ethps open` with no window at all.
func ethps(dir string, setup bool, command string) error {
	cmd := exec.Command("cmd.exe")
	if setup {
		cmd.SysProcAttr = &syscall.SysProcAttr{CmdLine: `/c ""` + filepath.Join(dir, "Install ETHPS.cmd") + `""`}
	} else {
		cmd.SysProcAttr = &syscall.SysProcAttr{CmdLine: `/c ""` + filepath.Join(dir, "ethps.cmd") + `" ` + command + `"`, CreationFlags: createNoWindow, HideWindow: true}
	}
	cmd.Dir = dir
	return cmd.Start()
}

func fail(text string) {
	user32 := syscall.NewLazyDLL("user32.dll")
	t, _ := syscall.UTF16PtrFromString(text)
	c, _ := syscall.UTF16PtrFromString("ETHPS")
	user32.NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(t)), uintptr(unsafe.Pointer(c)), 0x10)
}
