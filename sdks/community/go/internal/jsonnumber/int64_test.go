package jsonnumber

import (
	"math"
	"testing"
)

func TestInt64RequiresNumericJSON(t *testing.T) {
	for _, raw := range []string{"", "null", "true", "[]", "{}", `"1"`, "1/1", "0x10", "+1", "01", "1 2", "0e+", "NaN"} {
		if _, err := Int64([]byte(raw)); err == nil {
			t.Errorf("accepted nonnumeric JSON token %q", raw)
		}
	}
}

func TestInt64ExactValues(t *testing.T) {
	for raw, want := range map[string]int64{
		"9007199254740993":     9007199254740993,
		"9223372036854775807":  math.MaxInt64,
		"-9223372036854775808": math.MinInt64,
		"12.000":               12, "12e2": 1200, "100e-2": 1,
		"0e999999999999999999999999": 0,
	} {
		got, err := Int64([]byte(raw))
		if err != nil || got != want {
			t.Errorf("Int64(%q) = %d, %v; want %d", raw, got, err, want)
		}
	}
	for _, raw := range []string{"9223372036854775808", "-9223372036854775809", "1.0000000000000000000001", "1e999999999", "1e-999999999"} {
		if got, err := Int64([]byte(raw)); err == nil {
			t.Errorf("Int64(%q) = %d, want error", raw, got)
		}
	}
}
