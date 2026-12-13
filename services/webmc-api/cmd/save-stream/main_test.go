package main

import (
	"bytes"
	"strings"
	"testing"
)

func TestTransfer(t *testing.T) {
	const hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
	for _, tc := range []struct {
		data     string
		size     int64
		expected string
		ok       bool
	}{
		{"abc", 3, "", true}, {"abc", 3, hash, true}, {"a", 1, "", true},
		{"abd", 3, hash, false}, {"ab", 3, "", false}, {"abcd", 3, "", false},
		{"", 0, "", false}, {"", maxSize + 1, "", false},
	} {
		var out bytes.Buffer
		sum, err := transfer(strings.NewReader(tc.data), &out, tc.size, tc.expected)
		if (err == nil) != tc.ok || tc.ok && (out.String() != tc.data || tc.data == "abc" && sum != hash) || !tc.ok && tc.size > 0 && int64(out.Len()) >= tc.size {
			t.Errorf("%+v: %v %q", tc, err, out.String())
		}
	}
}
