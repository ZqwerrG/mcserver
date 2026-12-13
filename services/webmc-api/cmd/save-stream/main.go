// save-stream 只读写管道，不接触站点配置、网络或存档文件路径。
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
)

const maxSize = 128 << 20

// 最后一个字节必须等到长度、EOF 和可选的 SHA-256 都通过后才输出。
func transfer(src io.Reader, dst io.Writer, size int64, expected string) (string, error) {
	if size < 1 || size > maxSize {
		return "", errors.New("存档长度无效")
	}
	h := sha256.New()
	data := io.TeeReader(src, h)
	if _, err := io.CopyN(dst, data, size-1); err != nil {
		return "", err
	}
	var tail [2]byte
	n, err := io.ReadFull(data, tail[:])
	if n != 1 || err != io.ErrUnexpectedEOF {
		return "", errors.New("存档长度不匹配")
	}
	sum := hex.EncodeToString(h.Sum(nil))
	if expected != "" && !strings.EqualFold(sum, expected) {
		return "", errors.New("存档校验失败")
	}
	if _, err := dst.Write(tail[:1]); err != nil {
		return "", err
	}
	return sum, nil
}

func main() {
	if len(os.Args) != 3 {
		os.Exit(2)
	}
	size, err := strconv.ParseInt(os.Args[1], 10, 64)
	if err != nil {
		os.Exit(2)
	}
	sum, err := transfer(os.Stdin, os.Stdout, size, os.Args[2])
	if err != nil {
		os.Exit(1)
	}
	fmt.Fprintln(os.Stderr, sum)
}
