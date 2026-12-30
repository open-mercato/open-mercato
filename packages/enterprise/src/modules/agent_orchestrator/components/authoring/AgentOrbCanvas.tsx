"use client"

import * as React from 'react'
import { hexToRgbNormalized, orbPaletteSwatchStyle, type OrbPalette } from './orbPalettes'

const VERTEX_SHADER = 'attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}'

const FRAGMENT_SHADER = `precision highp float;
uniform vec2 R;uniform float T,A,F,E,B;uniform vec3 C1,C2,C3,P;uniform vec4 S[10];
float dsp(vec3 p){vec3 q=p*F;q+=.7*sin(q.yzx*1.2+vec3(T,T*.8,-T*.9));q+=.35*sin(q.zxy*1.9-T*.7);return (sin(q.x+T*.6)+sin(q.y-T*.5)+sin(q.z+T*.4))/3.;}
float smin(float a,float b,float k){float h=max(k-abs(a-b),0.)/k;return min(a,b)-h*h*k*.25;}
float map(vec3 p){float l=length(p);float d=l-.96-B;
if(l<1.6){vec3 k=p-normalize(vec3(P.xy,.7));d-=A*dsp(p)+.2*P.z*exp(-3.*dot(k,k));}
for(int i=0;i<10;i++){if(S[i].w>.004)d=smin(d,length(p-S[i].xyz)-S[i].w,.3);}return d;}
void main(){vec2 uv=(gl_FragCoord.xy*2.-R)/R.y*1.6;float px=3.2/R.y*1.4;
if(dot(uv,uv)>2.6){gl_FragColor=vec4(0.);return;}
vec3 p=vec3(uv,1.7);float m=9.,z=1.7,mz=0.;
for(int i=0;i<60;i++){float d=map(vec3(uv,z));if(d<m){m=d;mz=z;}if(d<.002||z<-1.7)break;z-=max(d*.6,.004);}
float al=1.-smoothstep(.003,px+.003,m);if(al<=0.){gl_FragColor=vec4(0.);return;}
if(m<.02){for(int i=0;i<5;i++)mz-=map(vec3(uv,mz))*.6;}
p=vec3(uv,mz);vec2 e=vec2(.012,-.012);
vec3 n=normalize(e.xyy*map(p+e.xyy)+e.yyx*map(p+e.yyx)+e.yxy*map(p+e.yxy)+e.xxx*map(p+e.xxx));
float w=dsp(p*.85+n*.35);float g=.5+.5*sin(w*3.2+n.y*1.5+T*.35);
vec3 c=mix(C1,C2,smoothstep(.1,.95,g));
c=mix(c,C3,smoothstep(.62,1.,.5+.5*sin(w*5.2-n.x*2.6+n.y*1.7-T*.3+1.8))*.6);
float df=.5+.5*dot(n,normalize(vec3(-.45,.75,.6)));c*=mix(.62,1.1,df);
float fr=pow(1.-clamp(n.z,0.,1.),2.6);c=mix(c,mix(C2,vec3(1.),.55),fr*.6);
float h=max(dot(n,normalize(vec3(-.4,.65,1.3))),0.);c+=pow(h,90.)*.85+pow(h,14.)*.16;
c+=E*.035*fr*C3;c=clamp(c,0.,1.);gl_FragColor=vec4(c*al,al);}`

const UNIFORM_NAMES = ['R', 'T', 'A', 'F', 'E', 'B', 'C1', 'C2', 'C3', 'P', 'S'] as const
type UniformName = (typeof UNIFORM_NAMES)[number]

export type AgentOrbCanvasProps = {
  palette: OrbPalette
  temperature: number
  maxSteps: number
  manualToolCount: number
  inheritedToolCount: number
  busy: boolean
  ariaLabel: string
}

export function AgentOrbCanvas({
  palette,
  temperature,
  maxSteps,
  manualToolCount,
  inheritedToolCount,
  busy,
  ariaLabel,
}: AgentOrbCanvasProps) {
  const wrapRef = React.useRef<HTMLDivElement | null>(null)
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null)
  const [fallbackMode, setFallbackMode] = React.useState(false)

  const propsRef = React.useRef({
    palette,
    temperature,
    maxSteps,
    manualToolCount,
    inheritedToolCount,
    busy,
  })
  propsRef.current = {
    palette,
    temperature,
    maxSteps,
    manualToolCount,
    inheritedToolCount,
    busy,
  }

  const pointerRef = React.useRef({ x: 0, y: 0, on: 0 })

  const handlePointerMove = React.useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const rect = wrapRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0 || rect.height <= 0) return
    pointerRef.current = {
      x: (((event.clientX - rect.left) / rect.width) * 2 - 1) * 1.45,
      y: -(((event.clientY - rect.top) / rect.height) * 2 - 1) * 1.45,
      on: 1,
    }
  }, [])

  const handlePointerLeave = React.useCallback(() => {
    pointerRef.current = { ...pointerRef.current, on: 0 }
  }, [])

  React.useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const gl = canvas.getContext('webgl', { alpha: true, premultipliedAlpha: true })
    if (!gl) {
      setFallbackMode(true)
      return
    }
    setFallbackMode(false)

    const program = gl.createProgram()
    if (!program) {
      setFallbackMode(true)
      return
    }

    const shaders: WebGLShader[] = []
    for (const [kind, src] of [
      [gl.VERTEX_SHADER, VERTEX_SHADER],
      [gl.FRAGMENT_SHADER, FRAGMENT_SHADER],
    ] as const) {
      const shader = gl.createShader(kind)
      if (!shader) {
        setFallbackMode(true)
        return
      }
      gl.shaderSource(shader, src)
      gl.compileShader(shader)
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader)
        setFallbackMode(true)
        return
      }
      gl.attachShader(program, shader)
      shaders.push(shader)
    }

    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      setFallbackMode(true)
      return
    }
    gl.useProgram(program)

    const buffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
    const attrib = gl.getAttribLocation(program, 'a')
    gl.enableVertexAttribArray(attrib)
    gl.vertexAttribPointer(attrib, 2, gl.FLOAT, false, 0, 0)

    const loc = {} as Record<UniformName, WebGLUniformLocation | null>
    for (const name of UNIFORM_NAMES) {
      loc[name] = gl.getUniformLocation(program, name)
    }

    const mediaQuery =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null

    let rafId = 0
    let t = 0
    let orbitPhase = 0
    let breathPhase = 0
    let last = 0
    let quality = 1
    let ema = 16
    let frame = 0
    let smoothed: Record<string, number> | null = null
    const dropletRadius = new Array<number>(10).fill(0)
    const dropletBuffer = new Float32Array(40)

    const draw = (now: number) => {
      rafId = window.requestAnimationFrame(draw)
      const still = mediaQuery?.matches === true
      const raw = last ? now - last : 16
      const dt = Math.min(0.05, raw / 1000 || 0.016)
      last = now

      if (raw < 1000) ema += (raw - ema) * 0.15
      frame += 1
      if (frame % 12 === 0 && ema > 30 && quality > 0.35) {
        quality = Math.max(0.35, quality * 0.75)
        ema = 16
      }

      const cur = propsRef.current
      const busyVal = cur.busy ? 1 : 0
      const clampedTemp = Math.min(1, Math.max(0, cur.temperature) / 1.5)
      const clampedSteps = Math.min(25, Math.max(1, cur.maxSteps))

      const goal: Record<string, number> = {
        A: 0.15 + clampedTemp * 0.22 + busyVal * 0.06,
        F: 1.75 + clampedSteps * 0.07,
        E: busyVal,
        V: 0.42 + clampedTemp * 0.7 + busyVal * 0.35,
        px: pointerRef.current.x,
        py: pointerRef.current.y,
        on: pointerRef.current.on,
      }
      cur.palette.colors.forEach((hex, idx) => {
        const [r, g, b] = hexToRgbNormalized(hex)
        goal[`c${idx}0`] = r
        goal[`c${idx}1`] = g
        goal[`c${idx}2`] = b
      })

      if (!smoothed) smoothed = { ...goal }
      const settling = smoothed.E > 0.002
      const easeRate = cur.busy ? 3.0 : settling ? 2.4 : 4.5
      const ease = still && !cur.busy && !settling ? 1 : 1 - Math.exp(-dt * easeRate)
      for (const key of Object.keys(goal)) {
        smoothed[key] += (goal[key] - smoothed[key]) * ease
      }
      if (smoothed.E < 0.001 && !cur.busy) smoothed.E = 0

      if (!still) {
        t += dt * smoothed.V
        orbitPhase += dt * (0.32 + smoothed.E * 0.22)
        breathPhase += dt * (0.85 + smoothed.E * 0.65)
      } else if (cur.busy || settling) {
        // Under prefers-reduced-motion, keep idle still but gently glide in/out while a draft test runs
        const reducedSpeed = 0.35 * Math.max(cur.busy ? 1 : 0, smoothed.E)
        t += dt * reducedSpeed
        orbitPhase += dt * 0.28 * reducedSpeed
        breathPhase += dt * 1.2 * reducedSpeed
      }

      const time = t + 3
      const totalDroplets = Math.min(10, cur.manualToolCount + cur.inheritedToolCount)
      for (let i = 0; i < 10; i += 1) {
        const targetR = i < totalDroplets ? (i < cur.manualToolCount ? 0.085 : 0.12) : 0
        dropletRadius[i] += (targetR - dropletRadius[i]) * ease
        const angle = i * 2.4 + orbitPhase
        const tilt = 0.35 + (i % 3) * 0.55
        const orbitR = dropletRadius[i] > 0.01 ? 0.95 + 0.38 * Math.min(1, dropletRadius[i] / 0.08) : 0
        const x = Math.cos(angle) * orbitR
        const y = Math.sin(angle) * orbitR
        dropletBuffer.set(
          [x, y * Math.cos(tilt) * (i % 2 ? -1 : 1), y * Math.sin(tilt) + 0.15, dropletRadius[i]],
          i * 4,
        )
      }

      const dpr = Math.min(window.devicePixelRatio || 1, 1.5)
      const size = Math.max(2, Math.min(720, Math.round(canvas.clientWidth * dpr * quality)))
      if (canvas.width !== size) {
        canvas.width = size
        canvas.height = size
      }

      gl.viewport(0, 0, size, size)
      gl.uniform2f(loc.R, size, size)
      gl.uniform1f(loc.T, time)
      gl.uniform1f(loc.A, smoothed.A)
      gl.uniform1f(loc.F, smoothed.F)
      gl.uniform1f(loc.E, smoothed.E)
      gl.uniform1f(loc.B, Math.sin(breathPhase) * (0.015 + smoothed.E * 0.025))
      gl.uniform3f(loc.C1, smoothed.c00, smoothed.c01, smoothed.c02)
      gl.uniform3f(loc.C2, smoothed.c10, smoothed.c11, smoothed.c12)
      gl.uniform3f(loc.C3, smoothed.c20, smoothed.c21, smoothed.c22)
      gl.uniform3f(loc.P, smoothed.px, smoothed.py, smoothed.on)
      gl.uniform4fv(loc.S, dropletBuffer)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    }

    rafId = window.requestAnimationFrame(draw)
    return () => {
      window.cancelAnimationFrame(rafId)
      if (buffer) gl.deleteBuffer(buffer)
      for (const shader of shaders) gl.deleteShader(shader)
      gl.deleteProgram(program)
    }
  }, [])

  return (
    <div
      ref={wrapRef}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      className="relative aspect-square w-full max-w-[300px] touch-pan-y"
      data-testid="agent-orb-wrap"
    >
      {fallbackMode ? (
        <div
          role="img"
          aria-label={ariaLabel}
          className={busy ? 'absolute inset-[14%] animate-pulse rounded-full shadow-lg' : 'absolute inset-[14%] rounded-full shadow-lg'}
          style={{ background: orbPaletteSwatchStyle(palette) }}
        />
      ) : (
        <canvas
          ref={canvasRef}
          role="img"
          aria-label={ariaLabel}
          className="pointer-events-none absolute -left-[5%] -top-[5%] h-[110%] w-[110%]"
        />
      )}
    </div>
  )
}
