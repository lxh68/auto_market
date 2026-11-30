package main

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

var mode = "start"

const (
	serverURL = "http://127.0.0.1:8788/"
	healthURL = "http://127.0.0.1:8788/__health"
	stopURL   = "http://127.0.0.1:8788/__shutdown"
)

func utf16Pointer(value string) *uint16 {
	pointer, _ := syscall.UTF16PtrFromString(value)
	return pointer
}

func messageBox(title, message string, flags uintptr) {
	user32 := syscall.NewLazyDLL("user32.dll")
	procedure := user32.NewProc("MessageBoxW")
	procedure.Call(0, uintptr(unsafe.Pointer(utf16Pointer(message))), uintptr(unsafe.Pointer(utf16Pointer(title))), flags)
}

func executableDirectory() (string, error) {
	executable, errorValue := os.Executable()
	if errorValue != nil {
		return "", errorValue
	}
	return filepath.Dir(executable), nil
}

func healthy() bool {
	client := &http.Client{Timeout: 800 * time.Millisecond}
	response, errorValue := client.Get(healthURL)
	if errorValue != nil {
		return false
	}
	defer response.Body.Close()
	return response.StatusCode == http.StatusOK
}

func openBrowser() error {
	command := exec.Command("rundll32.exe", "url.dll,FileProtocolHandler", serverURL)
	command.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return command.Start()
}

func startServer(root string) error {
	nodePath := filepath.Join(root, "runtime", "node.exe")
	serverPath := filepath.Join(root, "server.mjs")
	if _, errorValue := os.Stat(nodePath); errorValue != nil {
		return fmt.Errorf("缺少运行文件：%s", nodePath)
	}
	logFile, errorValue := os.OpenFile(filepath.Join(root, "email-builder.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644)
	if errorValue != nil {
		return errorValue
	}
	command := exec.Command(nodePath, serverPath)
	command.Dir = root
	command.Env = append(os.Environ(), "HOST=127.0.0.1", "PORT=8788", "OPEN_BROWSER=false")
	command.Stdout = logFile
	command.Stderr = logFile
	command.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
	if errorValue = command.Start(); errorValue != nil {
		logFile.Close()
		return errorValue
	}
	return command.Process.Release()
}

func start(root string) {
	if healthy() {
		if errorValue := openBrowser(); errorValue != nil {
			messageBox("KULON 邮件生成器", "生成器已经运行，请在浏览器访问：\n"+serverURL, 0x40)
		}
		return
	}
	if errorValue := startServer(root); errorValue != nil {
		messageBox("KULON 邮件生成器", "启动失败：\n"+errorValue.Error(), 0x10)
		return
	}
	for attempt := 0; attempt < 40; attempt++ {
		time.Sleep(250 * time.Millisecond)
		if healthy() {
			if errorValue := openBrowser(); errorValue != nil {
				messageBox("KULON 邮件生成器", "生成器已启动，请在浏览器访问：\n"+serverURL, 0x40)
			}
			return
		}
	}
	messageBox("KULON 邮件生成器", "启动超时。请查看同目录下的 email-builder.log。", 0x10)
}

func stop(root string) {
	tokenBytes, errorValue := os.ReadFile(filepath.Join(root, "data", "control-token.txt"))
	if errorValue != nil {
		messageBox("KULON 邮件生成器", "关闭失败：缺少控制文件。", 0x10)
		return
	}
	request, _ := http.NewRequest(http.MethodPost, stopURL, bytes.NewReader(nil))
	request.Header.Set("X-Control-Token", strings.TrimSpace(string(tokenBytes)))
	client := &http.Client{Timeout: 3 * time.Second}
	response, errorValue := client.Do(request)
	if errorValue != nil {
		messageBox("KULON 邮件生成器", "生成器当前没有运行。", 0x40)
		return
	}
	io.Copy(io.Discard, response.Body)
	response.Body.Close()
	if response.StatusCode != http.StatusOK {
		messageBox("KULON 邮件生成器", "关闭请求未通过验证。", 0x10)
		return
	}
	messageBox("KULON 邮件生成器", "生成器已经关闭。", 0x40)
}

func main() {
	root, errorValue := executableDirectory()
	if errorValue != nil {
		messageBox("KULON 邮件生成器", "无法确定程序目录。", 0x10)
		return
	}
	if mode == "stop" {
		stop(root)
		return
	}
	start(root)
}
