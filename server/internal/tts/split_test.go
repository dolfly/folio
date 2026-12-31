package tts

import (
	"reflect"
	"testing"
)

func TestSplitSentences(t *testing.T) {
	tests := []struct {
		name string
		in   string
		want []string
	}{
		{
			name: "single sentence",
			in:   "你好。",
			want: []string{"你好。"},
		},
		{
			name: "three Chinese sentences",
			in:   "第一句。第二句！第三句？",
			want: []string{"第一句。", "第二句！", "第三句？"},
		},
		{
			name: "newlines split",
			in:   "第一行\n第二行",
			want: []string{"第一行", "第二行"},
		},
		{
			name: "blank lines dropped",
			in:   "第一句。\n\n\n第二句。",
			want: []string{"第一句。", "第二句。"},
		},
		{
			name: "English with punctuation",
			in:   "Hello world. How are you? Fine!",
			want: []string{"Hello world.", "How are you?", "Fine!"},
		},
		{
			name: "delimiter kept with sentence",
			in:   "一；二；三",
			want: []string{"一；", "二；", "三"},
		},
		{
			name: "empty input",
			in:   "",
			want: nil,
		},
		{
			name: "whitespace only",
			in:   "   \n\t  ",
			want: nil,
		},
		{
			name: "no trailing delimiter",
			in:   "没有结尾标点",
			want: []string{"没有结尾标点"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := SplitSentences(tt.in)
			if !reflect.DeepEqual(got, tt.want) {
				t.Errorf("SplitSentences(%q) = %#v, want %#v", tt.in, got, tt.want)
			}
		})
	}
}
