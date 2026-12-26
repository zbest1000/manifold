-- EMQX rule for Manifold pipeline "Raw to UNS"
-- Coverage: FULL
-- Action: republish, topic ${out_topic}, payload ${out_payload}, QoS 1, retain true
-- The lines below are the rule SQL. Lines that start with -- are comments for the reader; leave them out when you paste.
FOREACH jq('
def num:
  if type == "number" then .
  elif type == "boolean" then (if . then 1 else 0 end)
  elif type == "null" then 0
  elif type == "string" then
    if test("^\\s*[+-]?([0-9]+\\.?[0-9]*|\\.[0-9]+)([eE][+-]?[0-9]+)?\\s*$") then
      (gsub("\\s"; "") | tonumber | if . >= 1.7976931348623157e308 or . <= -1.7976931348623157e308 then error("refused: number outside the double range") else . end)
    elif . == "" or test("^\\s+$") then 0
    elif test("^\\s*(0[xXoObB]|[+-]?Infinity)") then error("refused: numeric text that is hexadecimal, octal, binary or Infinity")
    else null end
  elif type == "array" then error("refused: an array where a number is expected")
  else null end;
def mm($f; $t; $i):
  if ($f | length) == $i then ($t | length) == $i
  elif $f[$i] == "#" then (($i == 0 and ($t[0] | startswith("$"))) | not)
  elif ($t | length) <= $i then false
  elif $f[$i] == "+" then (if $i == 0 and ($t[0] | startswith("$")) then false else mm($f; $t; $i + 1) end)
  elif $f[$i] == $t[$i] then mm($f; $t; $i + 1)
  else false end;
.topic as $topic | .ts as $now | .payload as $raw
| ($topic | split("/")) as $seg
| (if ($topic | startswith("spBv1.0/")) or (("/" + $topic + "/") | test("/(N|D)(BIRTH|DEATH|DATA|CMD)/")) then error("refused: a Sparkplug B topic") else . end)
| (if ($topic | test("[{}]")) then error("refused: a topic that holds a brace") else . end)
| (if ($raw | test("\ufffd")) then error("refused: a payload that is not UTF-8 text") else . end)
| (if ($raw | test("^[ \\t\\n\\r]*[\\[{\"0-9tfn-]")) then
     (if ($raw | test("(^|[\\[,:\\s])-?(NaN|Infinity)")) then error("refused: NaN or Infinity in the payload") else ([$raw | fromjson?] | if length == 0 then $raw else .[0] end) end)
   else $raw end) as $in
| (if ([$in | .. | numbers | select(. >= 1.7976931348623157e308 or . <= -1.7976931348623157e308)] | length) > 0 then error("refused: number outside the double range") else . end)
| ($in | if type == "object" and has("v") and ((keys - ["v", "t", "q"]) | length) == 0 then
     {t: (.t | if type == "number" and . > 0 then . elif type == "string" then error("refused: a text timestamp in a {v,t,q} envelope") else null end), q: (.q | if type == "number" and . >= 0 then . else null end)}
   else {t: null, q: null} end) as $tvq
| $in
| ((num as $v | if $v == null then . else ($v * 0.1 + 0) end))
| ({v: ., t: (if $tvq.t != null and $tvq.t >= 946684800000 and $tvq.t <= $now + 86400000 then $tvq.t else $now end), q: (if $tvq.q == 0 or $tvq.q == 64 or $tvq.q == 192 then $tvq.q else 192 end)})
| {topic: ("acme/" + ($seg[1] // "") + "/" + ($seg[3:] | join("/"))), payload: (if type == "string" then . else tojson end)}
| select(mm(["plant","+","raw","#"]; (.topic | split("/")); 0) | not)
', map_put('topic', topic, map_put('ts', timestamp, map_put('payload', payload, json_decode('{}')))))
DO item.topic as out_topic, item.payload as out_payload
FROM "plant/+/raw/#"
