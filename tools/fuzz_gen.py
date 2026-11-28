"""Random Thumb instructions run in Unicorn: tests/cpu_cases.json for tests/test_cpu_fuzz.js (pip unicorn)."""
import os
# Differential test of the Thumb interpreter against Unicorn: random 16-bit
# instructions (data processing, shifts, loads/stores, stack, extends, rev,
# hi-register ops, conditional branches) from random register/flag states.
import random, json, struct
from unicorn import *
from unicorn.arm_const import *
random.seed(7)
CODE=0x20000000; DATA=0x20001000; DSIZE=0x1000
REGS=[UC_ARM_REG_R0+i for i in range(13)]
def rnd_op():
    while True:
        k=random.randrange(12)
        if k==0: op=random.randrange(0x0000,0x1800)          # shift imm
        elif k==1: op=random.randrange(0x1800,0x2000)        # add/sub
        elif k==2: op=random.randrange(0x2000,0x4000)        # mov/cmp/add/sub imm
        elif k==3: op=random.randrange(0x4000,0x4400)        # data processing
        elif k==4:                                            # hi reg add/cmp/mov (no pc dest)
            op=random.randrange(0x4400,0x4700)
            rd=(op&7)|((op>>4)&8); rm=(op>>3)&15
            if rd in (13,15) or rm in (13,15): continue
            if ((op>>8)&3)==1 and rd<8 and rm<8: continue   # unpredictable CMP lo,lo
        elif k==5: op=random.randrange(0x5000,0x6000)        # ldr/str reg offset
        elif k==6: op=random.randrange(0x6000,0x9000)        # ldr/str imm (word/byte/half)
        elif k==7: op=0xB200|random.randrange(256)           # sxth/sxtb/uxth/uxtb
        elif k==8: op=random.choice([0xBA00,0xBA40,0xBAC0])|random.randrange(64)   # rev
        elif k==9: op=0xD000|(random.randrange(14)<<8)|random.randrange(256)  # bcond
        elif k==10: op=random.randrange(0x4000,0x4400)
        else: op=random.randrange(0x0000,0x4000)
        return op
cases=[]
for n in range(int(os.environ.get("N","20000"))):
    op=rnd_op()
    regs=[random.choice([0,1,0x7fffffff,0x80000000,0xffffffff,random.getrandbits(32),random.randrange(32),random.randrange(256)]) for _ in range(13)]
    # loads/stores: keep base+offset inside DATA
    if 0x5000<=op<0x9000:
        for i in range(8): regs[i]=DATA+random.randrange(0,0x200)&~3 if random.random()<0.5 else random.randrange(0,0x100)&~3
        if 0x5000<=op<0x6000:
            rn=(op>>3)&7; rm=(op>>6)&7
            regs[rn]=DATA+0x100; regs[rm]=random.randrange(0,0x80)&~3
        else:
            rn=(op>>3)&7; regs[rn]=DATA+0x100
        # alignment: word ops need aligned addresses; skip unaligned to keep both legal
    nzcv=random.randrange(16)
    mem=bytes(random.getrandbits(8) for _ in range(0x400))
    u=Uc(UC_ARCH_ARM, UC_MODE_THUMB|UC_MODE_MCLASS)
    u.mem_map(CODE,0x1000); u.mem_map(DATA,DSIZE)
    u.mem_write(CODE, struct.pack('<HH',op,0xbf00)); u.mem_write(DATA+0x100-0x100, mem)
    for i,r in enumerate(REGS): u.reg_write(r,regs[i])
    u.reg_write(UC_ARM_REG_SP, DATA+0x800)
    u.reg_write(UC_ARM_REG_XPSR, (nzcv<<28)|(1<<24))
    try:
        u.emu_start(CODE|1, CODE+0x10, count=1)
    except UcError as e:
        continue
    out=[u.reg_read(r) for r in REGS]
    pc=u.reg_read(UC_ARM_REG_PC); xpsr=u.reg_read(UC_ARM_REG_XPSR)
    memo=bytes(u.mem_read(DATA,0x400))
    cases.append(dict(op=op,regs=regs,nzcv=nzcv,mem=mem.hex(),out=out,pc=pc,nzcvo=xpsr>>28,memo=memo.hex()))
json.dump(cases,open(os.path.join(os.path.dirname(os.path.abspath(__file__)),'..','tests','cpu_cases.json'),'w'))
print(len(cases))
