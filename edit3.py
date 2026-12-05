p='/tmp/anvil-space/lib/disk-space-tool.js'
s=open(p).read()
a="${f.path || f.id} (${f.why || 'failed'})"
assert a in s
s=s.replace(a,"${f.path || f.id} (${f.why || 'failed'}${f.holding ? `; what is left is in ${f.holding}` : ''})")
open(p,'w').write(s)
