'use client';

import { useState, useRef, useCallback, useEffect } from 'react';
import { StackFrame, HeapObject, LoopState } from '../types/memory';

type ReturnEntry = { line: number; swallowed: number; targetVar?: string; funcLine?: number };

interface Snapshot {
  stack: StackFrame[];
  heap: HeapObject[];
  globals: any[];
  currentLine: number;
  history: string[];
  loopStack: LoopState[];
  structDefs: Record<string, any>;
  returnStack: ReturnEntry[];
  swallowedLines: number;
  errors: { line: number; message: string }[];
  finished: boolean;
  pendingElseIf: number | null;
}

const MAX_SNAPSHOTS = 500;

// ---- source helpers (pure: they only read the program text) ----------------

/** The code part of a line: comments removed. */
const codeOf = (text: string) => text.split('//')[0].split('/*')[0];

/** Position of the `}` that closes the first `{` found at or after (line, col). Strings and comments are ignored. */
function matchClose(lines: string[], line: number, col = 0): { line: number; col: number } | null {
  let depth = 0, opened = false;
  for (let i = line; i < lines.length; i++) {
    const text = codeOf(lines[i]);
    let inStr: string | null = null;
    for (let c = i === line ? col : 0; c < text.length; c++) {
      const ch = text[c];
      if (inStr) { if (ch === '\\') c++; else if (ch === inStr) inStr = null; continue; }
      if (ch === '"' || ch === "'") { inStr = ch; continue; }
      if (ch === '{') { depth++; opened = true; }
      else if (ch === '}' && opened) { depth--; if (depth === 0) return { line: i, col: c }; }
    }
  }
  return null;
}

/** Line of the `{` matched by the first `}` on `line`. */
function findOpener(lines: string[], line: number): number {
  const first = codeOf(lines[line]).indexOf('}');
  if (first === -1) return -1;
  let depth = 0;
  for (let i = line; i >= 0; i--) {
    const text = codeOf(lines[i]);
    for (let c = i === line ? first : text.length - 1; c >= 0; c--) {
      if (text[c] === '}') depth++;
      else if (text[c] === '{') { depth--; if (depth === 0) return i; }
    }
  }
  return -1;
}

const FUNC_HEADER = /^(?:static\s+|unsigned\s+|const\s+)*(int|void|char|float|double|long|short|struct\s+\w+)\s*\**\s*(\w+)\s*\(([^;]*)\)\s*\{?\s*$/;

/** The function name if this line is a function definition header (not main's caller, not a prototype). */
function functionNameOf(text: string): string | null {
  const t = codeOf(text).trim();
  if (/^(if|for|while|switch|return|else)\b/.test(t)) return null;
  const m = t.match(FUNC_HEADER);
  return m ? m[2] : null;
}

/** Line of a function's header: the line itself, or the line before when `{` sits on its own line. */
function headerLineOf(lines: string[], openerLine: number): number {
  if (openerLine < 0) return -1;
  if (functionNameOf(lines[openerLine])) return openerLine;
  if (codeOf(lines[openerLine]).trim() === '{' && openerLine > 0 && functionNameOf(lines[openerLine - 1])) return openerLine - 1;
  return -1;
}

/** Split on commas that are not inside (), [] or {} or quotes. */
function splitTopLevel(s: string, sep = ','): string[] {
  const out: string[] = []; let cur = '', depth = 0, inStr: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) { cur += ch; if (ch === '\\') { cur += s[++i] ?? ''; } else if (ch === inStr) inStr = null; continue; }
    if (ch === '"' || ch === "'") { inStr = ch; cur += ch; continue; }
    if ('([{'.includes(ch)) depth++;
    if (')]}'.includes(ch)) depth--;
    if (ch === sep && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Build the flattened array value `{[0]: 5, [1]: 2}` used by the visualiser. */
const arrayValue = (vals: string[]) => '{' + vals.map((v, k) => `[${k}]: ${v}`).join(', ') + '}';
const arrayLength = (value: string) => (value.match(/\[\d+\]:/g) || []).length;

export function useCompiler(initialCode: string) {
  const [stack, setStack] = useState<StackFrame[]>([]);
  const [heap, setHeap] = useState<HeapObject[]>([]);
  const [globals, setGlobals] = useState<any[]>([]);
  const [code, setCode] = useState(initialCode);
  const [currentLine, setCurrentLine] = useState(-1);
  const [history, setHistory] = useState<string[]>(["SYSTEM_BOOT: READY"]);
  const [isAutoStepping, setIsAutoStepping] = useState(false);
  const [wasAutoStepping, setWasAutoStepping] = useState(false);
  const [isAwaitingInput, setIsAwaitingInput] = useState(false);
  const [userInput, setUserInput] = useState("");
  const [inputTarget, setInputTarget] = useState<{name: string, type: string} | null>(null);
  
  const [loopStack, setLoopStack] = useState<LoopState[]>([]);
  const [structDefs, setStructDefs] = useState<Record<string, {name: string, type: string}[]>>({});
  const [returnStack, setReturnStack] = useState<ReturnEntry[]>([]);
  // Line of an `else if` that the previous step jumped to because the `if` above it was false:
  // that line is then evaluated as an `if` instead of being skipped.
  const [pendingElseIf, setPendingElseIf] = useState<number | null>(null);
  const [swallowedLines, setSwallowedLines] = useState(1);
  const [errors, setErrors] = useState<{ line: number, message: string }[]>([]);
  // Time travel: `past` holds the states before the current one, `future` the states after it
  // (only non-empty after stepping back). `finished` is true once main() has ended.
  const [finished, setFinished] = useState(false);
  const [past, setPast] = useState<Snapshot[]>([]);
  const [future, setFuture] = useState<Snapshot[]>([]);

  const logEndRef = useRef<HTMLDivElement>(null);
  const stepTimerRef = useRef<NodeJS.Timeout|null>(null);

  useEffect(() => {
    if (logEndRef.current) {
      logEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [history]);

  const logMessage = useCallback((msg: string, type: string = 'system') => {
    setHistory(prev => [...prev, msg].slice(-200));
  }, []);

  const pushFrame = useCallback((name: string) => {
    const baseAddress = 0x7FFFFFFF;
    const offset = stack.length * 0x1000;
    const address = `0x${(baseAddress - offset).toString(16).toUpperCase()}`;
    
    const newFrame: StackFrame = {
      id: address,
      functionName: name,
      variables: [
        { 
          id: Math.random().toString(), 
          name: 'ret_addr', 
          type: 'value', 
          value: '0x400' + Math.floor(Math.random() * 99),
          address: address,
          size: 8
        }
      ]
    };
    setStack(prev => [...prev, newFrame]);
    logMessage(`PUSH: Stack pointer moved DOWN to ${address}. LIFO: Only this new frame is accessible.`);
  }, [stack.length, logMessage]);

  const popFrame = useCallback(() => {
    setStack(prev => {
        if (prev.length === 0) return prev;
        const removed = prev[prev.length - 1];
        logMessage(`POP: LIFO policy active. Removed top frame at ${removed.id}. Pointer moves UP.`);
        return prev.slice(0, -1);
    });
  }, [logMessage]);

  const resetCompiler = useCallback(() => {
    setStack([]);
    setHeap([]);
    setGlobals([]);
    setReturnStack([]);
    setLoopStack([]);
    setStructDefs({});
    setFinished(false);
    setPendingElseIf(null);
    setPast([]);
    setFuture([]);
    
    const lines = code.split('\n');
    let mainIdx = -1;
    const detectedGlobals: any[] = [];
    const localStructDefs: Record<string, {name: string, type: string}[]|any> = {};

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].split('//')[0].split('/*')[0].trim();
        
        // Match struct definition
        if (line.startsWith('struct') && line.includes('{')) {
          // One-line definition, e.g. `struct P { int x; int y; };` - parse the fields in place.
          // (Without this the scan below would skip ahead and swallow main().)
          const inlineDef = line.match(/^struct\s+(\w+)\s*\{([^}]*)\}\s*;?$/);
          if (inlineDef) {
            const inlineFields: {name: string, type: string}[] = [];
            inlineDef[2].split(';').forEach(part => {
              const m = part.trim().match(/^(int|char|float|double|struct\s+\w+)\s+(\w+)$/);
              if (m) inlineFields.push({ type: m[1], name: m[2] });
            });
            localStructDefs[inlineDef[1]] = inlineFields;
            continue;
          }
          const nameMatch = line.match(/struct\s+(\w+)\s*\{/);
          if (nameMatch) {
            const structName = nameMatch[1];
            const fields: {name: string, type: string}[] = [];
            let j = i + 1;
            while (j < lines.length && !lines[j].includes('}')) {
              const fieldLine = lines[j].trim();
              const fieldMatch = fieldLine.match(/^(int|char|float|double|struct\s+\w+)\s+(\w+);/);
              if (fieldMatch) {
                fields.push({ type: fieldMatch[1], name: fieldMatch[2] });
              }
              j++;
            }
            localStructDefs[structName] = fields;
            i = j; // skip the struct body
          }
          continue;
        }

        if (line.includes('int main(') || line.includes('void main(')) {
            mainIdx = i;
            break;
        }

        const globalMatch = line.match(/^(int|char|float|double)\s+([a-zA-Z_]\w*)\s*(?:=\s*(.*))?;$/);
        if (globalMatch) {
            const type = globalMatch[1];
            const name = globalMatch[2];
            const initialVal = globalMatch[3] ? globalMatch[3].trim() : '0';
            detectedGlobals.push({
                id: Math.random().toString(),
                name,
                type: 'value',
                value: initialVal,
                address: `0x${(0x400000 + detectedGlobals.length * 4).toString(16).toUpperCase()}`,
                size: 4
            });
        }
    }
    
    setGlobals(detectedGlobals);
    setStructDefs(localStructDefs);
    setCurrentLine(mainIdx !== -1 ? mainIdx : 0);
    setIsAutoStepping(false);
    setIsAwaitingInput(false);
    logMessage(mainIdx !== -1 ? `SYSTEM_RESET: Entry_point found at line ${mainIdx + 1}. Detected ${detectedGlobals.length} globals.` : "SYSTEM_RESET: Entry_point 'main' NOT found! Starting from line 1.");
  }, [code, logMessage]);

  const updateOrAddVariable = useCallback((name: string, value: string, type: 'value' | 'pointer' | 'struct' | 'array' = 'value') => {
    const normalizedNameString = name.replace('->', '.');
    // If it's a deep access like struct.field = val
    const nameParts = normalizedNameString.split('.');
    const rootName = nameParts[0];
    const tailParts = nameParts.slice(1);
    const isPtrAccess = name.includes('->') || name.startsWith('*');
    
    if (isPtrAccess) {
      let targetAddr = '';
      let subKey = '';

      if (name.startsWith('*')) {
        // Multi-level dereference: **k = 5
        targetAddr = evaluateExpression(name.substring(1));
      } else if (name.includes('->')) {
        // Pointer access: ptr->field = 10
        const root = name.split('->')[0];
        subKey = '.' + name.split('->').slice(1).join('.');
        targetAddr = evaluateExpression(root);
      }

      if (targetAddr.startsWith('0x')) {
         const heapObj = heap.find(h => h.address === targetAddr);
         if (heapObj) {
            setHeap(prev => prev.map(h => {
              if (h.id === heapObj.id) {
                if (!subKey) return { ...h, value };
                let newValue = h.value;
                if (newValue === '{}' || newValue === '0') newValue = '{}';
                const escapedSub = subKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const entryRegex = new RegExp(`\\${escapedSub}:\\s*[^,}]+`);
                if (newValue.match(entryRegex)) {
                  newValue = newValue.replace(entryRegex, `${subKey}: ${value}`);
                } else {
                  if (newValue === '{}') newValue = `{${subKey}: ${value}}`;
                  else newValue = newValue.replace('}', `, ${subKey}: ${value}}`);
                }
                return { ...h, value: newValue };
              }
              return h;
            }));
            return;
         }

         let successStackUpdate = false;
         setStack(prev => {
            const next = [...prev];
            for (let i = next.length - 1; i >= 0; i--) {
                const targetVar = next[i].variables.find(v => v.address === targetAddr);
                if (targetVar) {
                    targetVar.value = value;
                    successStackUpdate = true;
                    break;
                }
            }
            return next;
         });
         if (successStackUpdate) return;
      }
    }

    if (stack.length === 0 || !stack[stack.length-1].variables.find(v => v.name === rootName)) {
       const globalIdx = globals.findIndex(g => g.name === rootName);
       if (globalIdx !== -1) {
          setGlobals(prev => {
            const next = [...prev];
            if (tailParts.length === 0) {
              next[globalIdx] = { ...next[globalIdx], value };
            } else {
              // Update nested property in a flattened struct string like {.fan.isOn: 0, .fan.power: 0}
              let curVal = next[globalIdx].value;
              const targetPath = tailParts.join('.');
              const keySearch = `.${targetPath}:`;
              
              if (curVal.includes(keySearch)) {
                const escapedPath = targetPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                // Support optional spaces and different value formats
                const regex = new RegExp(`\\.${escapedPath}:\\s*[^,}]+`);
                curVal = curVal.replace(regex, `.${targetPath}: ${value}`);
              } else {
                if (curVal === '0' || curVal === 'NULL' || !curVal.includes('{')) {
                  curVal = `{.${targetPath}: ${value}}`;
                } else {
                  curVal = curVal.replace('}', `, .${targetPath}: ${value}}`);
                }
              }
              next[globalIdx] = { ...next[globalIdx], value: curVal };
            }
            return next;
          });
          return;
       }
    }

    if (stack.length === 0) {
       setGlobals(prev => [...prev, {
         id: Math.random().toString(),
         name: normalizedNameString,
         type,
         value,
         address: `0x${(0x400000 + prev.length * 4).toString(16).toUpperCase()}`,
         size: 4
       }]);
       return;
    }

    setStack(prev => {
      const updated = [...prev];
      if (updated.length === 0) return prev;
      let targetFrameIdx = -1;
      let varIndex = -1;
      for (let i = updated.length - 1; i >= 0; i--) {
        const idx = updated[i].variables.findIndex(v => v.name === rootName);
        if (idx !== -1) {
          targetFrameIdx = i;
          varIndex = idx;
          break;
        }
      }
      
      if (targetFrameIdx !== -1) {
        const frame = updated[targetFrameIdx];
        const newVars = [...frame.variables];
      if (tailParts.length === 0) {
        newVars[varIndex] = { ...newVars[varIndex], value };
      } else {
        // Update nested property in a flattened struct string like {.fan.isOn: 0, .fan.power: 0}
        let curVal = newVars[varIndex].value;
        const targetPath = tailParts.join('.');
        const keySearch = `.${targetPath}:`;
        
        if (curVal.includes(keySearch)) {
          const escapedPath = targetPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const regex = new RegExp(`\\.${escapedPath}:\\s*[^,}]+`);
          curVal = curVal.replace(regex, `.${targetPath}: ${value}`);
        } else {
          if (curVal === '0' || curVal === 'NULL' || !curVal.includes('{')) {
            curVal = `{.${targetPath}: ${value}}`;
          } else {
            curVal = curVal.replace('}', `, .${targetPath}: ${value}}`);
          }
        }
        newVars[varIndex] = { ...newVars[varIndex], value: curVal };
      }
        updated[targetFrameIdx] = { ...frame, variables: newVars };
      } else {
        const topFrameIndex = updated.length - 1;
        const frame = updated[topFrameIndex];
        const currentSize = frame.variables.reduce((sum, v) => sum + v.size, 0);
        const size = type === 'pointer' ? 8 : (type === 'struct' ? 32 : type === 'array' ? 40 : 4);
        const baseAddr = parseInt(frame.id, 16);
        const varAddrNum = baseAddr - currentSize - size;
        const address = `0x${varAddrNum.toString(16).toUpperCase()}`;
        updated[topFrameIndex] = {
          ...frame,
          variables: [...frame.variables, {
            id: Math.random().toString(),
            name: rootName,
            type,
            value,
            address,
            size
          }]
        };
      }
      return updated;
    });
  }, [heap, stack, globals]);

  const evaluateExpression = useCallback((expr: string): string => {
    if (!expr || expr.trim() === "") return "0";
    let finalExpr = expr.trim();
    if (stack.length === 0) return finalExpr;

    const findVariable = (name: string) => {
        if (stack.length > 0) {
            const currentFrame = stack[stack.length - 1];
            const v = currentFrame.variables.find(v => v.name === name);
            if (v) return v;
        }
        return globals.find(g => g.name === name) || null;
    };

    // sizeof: base types, whole arrays (4 bytes per element) and single elements / plain variables.
    const TYPE_SIZES: Record<string, number> = { char: 1, int: 4, float: 4, long: 8, double: 8 };
    finalExpr = finalExpr.replace(/\bsizeof\s*\(\s*(char|int|float|long|double)\s*\)/g, (_m, t) => String(TYPE_SIZES[t]));
    finalExpr = finalExpr.replace(/\bsizeof\s*(\()?\s*([a-zA-Z_]\w*)\s*(\[[^\]]*\])?\s*(\))?/g, (m, open, name, idx, close) => {
      if (Boolean(open) !== Boolean(close)) return m;
      const v = findVariable(name);
      if (!v) return m;
      if (v.type === 'array' && !idx) return String(arrayLength(v.value) * 4);
      return String(v.type === 'pointer' ? 8 : 4);
    });

    // Character literals are numbers in C: 'A' is 65. (Escapes: '\n', '\t', '\0', '\\', '\''.)
    const ESCAPES: Record<string, number> = { n: 10, t: 9, r: 13, '0': 0, '\\': 92, "'": 39, '"': 34 };
    const charCodes = (s: string) => s.replace(/'(\\.|[^\\'])'/g, (_m, ch: string) =>
      String(ch.length === 2 ? (ESCAPES[ch[1]] ?? ch.charCodeAt(1)) : ch.charCodeAt(0)));

    let iterations = 0;
    while (iterations < 100) {
      iterations++;
      finalExpr = charCodes(finalExpr);
      const derefAddrMatch = finalExpr.match(/\*(\(0x[0-9A-Fa-f]+\)|0x[0-9A-Fa-f]+)/);
      if (derefAddrMatch) {
         const fullDeref = derefAddrMatch[0];
         const targetAddr = derefAddrMatch[1].replace(/[()]/g, '');
         const heapTarget = heap.find(h => h.address === targetAddr);
         const stackTarget = [...stack].reverse().flatMap(f => f.variables).find(v => v.address === targetAddr);
         finalExpr = finalExpr.replace(fullDeref, heapTarget ? heapTarget.value : (stackTarget ? stackTarget.value : '0'));
         continue;
      }
      const derefVarMatch = finalExpr.match(/\*\s*([a-zA-Z_]\w*)/);
      if (derefVarMatch) {
        const varName = derefVarMatch[1];
        const v = findVariable(varName);
        if (v && (v.type === 'pointer' || v.value.startsWith('0x'))) {
          const targetAddr = v.value;
          const heapTarget = heap.find(h => h.address === targetAddr);
          const stackTarget = [...stack].reverse().flatMap(f => f.variables).find(v => v.address === targetAddr);
          finalExpr = finalExpr.replace(derefVarMatch[0], heapTarget ? heapTarget.value : (stackTarget ? stackTarget.value : '0'));
          continue;
        }
      }
      const addrMatch = finalExpr.match(/(?:&|&amp;)([a-zA-Z_]\w*)/);
      if (addrMatch) {
        const v = findVariable(addrMatch[1]);
        if (v) {
          finalExpr = finalExpr.replace(addrMatch[0], v.address);
          continue;
        }
      }
      const match = finalExpr.match(/(&|&amp;)?\b(?!(?:__SKIP__|__KEY__))([a-zA-Z_]\w*)\b((?:\[[^\]]+\]|\.[\w]+|->[\w]+)*)/);
      if (!match) break;
      const [fullMatch, isAddress, root, tail] = match;
      if (['int', 'char', 'float', 'double', 'void', 'struct', 'if', 'for', 'while', 'return', 'printf', 'scanf', 'malloc', 'free', 'sizeof', 'NULL'].includes(root)) {
        finalExpr = finalExpr.replace(fullMatch, root === 'NULL' ? '0' : `__KEY__${fullMatch}__`);
        continue;
      }
      const v = findVariable(root);
      if (v) {
        let resolvedValue = isAddress ? v.address : v.value;
        if (!isAddress && (v.type === 'array' || v.type === 'struct' || v.type === 'pointer') && tail) {
          const normalizedTail = tail.replace(/->/g, '.');
          let resolvedTail = normalizedTail;
          const indexMatches = Array.from(normalizedTail.matchAll(/\[([^\]]+)\]/g));
          for (const m of indexMatches) {
            const idxExpr = m[1];
            if (isNaN(Number(idxExpr))) {
               resolvedTail = resolvedTail.replace(`[${idxExpr}]`, `[${evaluateExpression(idxExpr)}]`);
            }
          }
          const searchKey = `${resolvedTail}:`;
          if (v.value.includes(searchKey)) {
            const startIdx = v.value.indexOf(searchKey) + searchKey.length;
            let depth = 0, actualEnd = -1;
            for (let i = startIdx; i < v.value.length; i++) {
               if (v.value[i] === '{' || v.value[i] === '[') depth++;
               if (v.value[i] === '}' || v.value[i] === ']') depth--;
               if (depth < 0 || (depth === 0 && (v.value[i] === ',' || v.value[i] === '}'))) { actualEnd = i; break; }
            }
            if (actualEnd !== -1) resolvedValue = v.value.substring(startIdx, actualEnd).trim();
          } else {
            const accessors = resolvedTail.match(/\[\d+\]|\.[\w]+/g) || [];
            let currentData = v.value;
            for (const acc of accessors) {
               const accKey = `${acc}:`;
               if (currentData.includes(accKey)) {
                  const startIdx = currentData.indexOf(accKey) + accKey.length;
                  let depth = 0, actualEnd = -1;
                  for (let i = startIdx; i < currentData.length; i++) {
                     if (currentData[i] === '{' || currentData[i] === '[') depth++;
                     if (currentData[i] === '}' || currentData[i] === ']') depth--;
                     if (depth < 0 || (depth === 0 && (currentData[i] === ',' || currentData[i] === '}'))) { actualEnd = i; break; }
                  }
                  if (actualEnd !== -1) currentData = currentData.substring(startIdx, actualEnd).trim(); else { currentData = '0'; break; }
               } else { currentData = '0'; break; }
            }
            resolvedValue = currentData;
          }
        }
        const escaped = fullMatch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const boundaryRegex = new RegExp(`(^|[^a-zA-Z0-9_])${escaped}(?![a-zA-Z0-9_])`, 'g');
        finalExpr = finalExpr.replace(boundaryRegex, (m, p1) => (p1 || '') + resolvedValue);
      } else {
        if (/^[a-zA-Z_]\w*$/.test(fullMatch)) {
          finalExpr = finalExpr.replace(fullMatch, `__SKIP__${fullMatch}__`);
        }
      }
    }

    finalExpr = finalExpr.replace(/__SKIP__(\w+)__/g, '0').replace(/__KEY__(\w+)__/g, '$1');
    
    // Convert hex to decimal before eval for arithmetic safety
    const isPureAddress = finalExpr.trim().match(/^0x[0-9A-Fa-f]+$/);
    if (!isPureAddress) {
      finalExpr = finalExpr.replace(/0x[0-9A-Fa-f]+/g, (m) => {
        try { return parseInt(m, 16).toString(); } catch { return '0'; }
      });
    }

    try {
        if (isPureAddress) return isPureAddress[0].trim();
        // Handle potential issues with scientific notation or weird characters from eval
        // eslint-disable-next-line no-eval
        let result = eval(finalExpr);
        
        // Handle overflow/NaN
        if (typeof result === 'number' && !isFinite(result)) return "0";
        if (result === undefined || result === null) return "0";

        if (typeof result === 'number' && finalExpr.includes('/') && !finalExpr.includes('.')) {
          result = Math.trunc(result);
        }
        
        return result.toString();
    } catch (e) {
        // If eval fails, it might be a literal string or an address that escaped regex
        return finalExpr.trim();
    }
  }, [stack, heap, globals]);

  const stepCodeCore = useCallback(() => {
    try {
      if (currentLine === -1) { resetCompiler(); return; }
      const lines = code.split('\n');
      if (currentLine >= lines.length) { setIsAutoStepping(false); setFinished(true); return; }

      let statement = "", swallowed = 0, i = currentLine, parenDepth = 0, bracketDepth = 0;
      while (i < lines.length) {
        let trimmed = lines[i].split('//')[0].split('/*')[0].trim();
        statement += (statement ? " " : "") + trimmed; swallowed++;
        parenDepth += (trimmed.match(/\(/g) || []).length - (trimmed.match(/\)/g) || []).length;
        bracketDepth += (trimmed.match(/\{/g) || []).length - (trimmed.match(/\}/g) || []).length;
        if (parenDepth <= 0) {
          if (trimmed.endsWith(';') || trimmed.endsWith('{') || trimmed.endsWith('}')) break;
          if (trimmed.match(/^(if|for|while|else|struct)/) && (trimmed.endsWith(')') || trimmed.endsWith('else') || trimmed.endsWith('{'))) break;
          if (trimmed.startsWith('#') || !trimmed) break;
        }
        i++;
      }
      setSwallowedLines(swallowed);
      let line = statement.startsWith('for') ? statement : statement.split(';')[0].trim();
    const remainingInLine = statement.startsWith('for') ? "" : statement.split(';').slice(1).join(';').trim();

      if (currentLine >= 0 && lines[currentLine].includes('main(') && stack.length === 0) { pushFrame('main'); setCurrentLine(prev => prev + 1); return; }

      // ---- helpers that act on the current state ---------------------------
      const truthy = (r: string) => r !== '0' && r !== 'false' && r !== '' && r !== 'null' && r !== 'undefined';
      const findVar = (name: string) => {
        const top = stack[stack.length - 1];
        return top?.variables.find(v => v.name === name) || globals.find(g => g.name === name) || null;
      };
      /** Store a value: `a[i] = v` updates one element of an array, anything else goes through updateOrAddVariable. */
      const assignTo = (target: string, value: string) => {
        const am = target.match(/^(\w+)\s*\[(.+)\]$/);
        const arr = am ? findVar(am[1]) : null;
        if (am && arr && arr.type === 'array') {
          const idx = evaluateExpression(am[2]);
          const re = new RegExp(`\\[${idx}\\]:\\s*[^,}]+`);
          const next = re.test(arr.value)
            ? arr.value.replace(re, `[${idx}]: ${value}`)
            : arr.value === '{}' ? `{[${idx}]: ${value}}` : arr.value.replace(/\}$/, `, [${idx}]: ${value}}`);
          updateOrAddVariable(am[1], next, 'array');
          return;
        }
        updateOrAddVariable(target, value);
      };
      /** Run a small statement: `int i = 0`, `x = e`, `x++`, `++x`, `x--`, `x += e` (and -=, *=, /=, %=). */
      const execSimple = (stmt: string) => {
        const s = stmt.trim().replace(/;$/, '').trim();
        if (!s) return;
        let m = s.match(/^(?:unsigned\s+)?(?:int|long|short|char|float|double)\s+(\w+)\s*=\s*(.+)$/);
        if (m) { updateOrAddVariable(m[1], evaluateExpression(m[2])); return; }
        m = s.match(/^(\+\+|--)\s*([\w.\[\]]+)$/);
        if (m) { assignTo(m[2], evaluateExpression(`(${m[2]}) ${m[1][0]} 1`)); return; }
        m = s.match(/^([\w.\[\]]+)\s*(\+\+|--)$/);
        if (m) { assignTo(m[1], evaluateExpression(`(${m[1]}) ${m[2][0]} 1`)); return; }
        m = s.match(/^([\w.\[\]]+)\s*([+\-*/%])=\s*(.+)$/);
        if (m) { assignTo(m[1], evaluateExpression(`(${m[1]}) ${m[2]} (${m[3]})`)); return; }
        m = s.match(/^([\w.\[\]]+)\s*=\s*(.+)$/);
        if (m) assignTo(m[1], evaluateExpression(m[2]));
      };
      /** Jump into a user function: push its frame, bind the arguments, remember where to come back to. */
      const callFunction = (funcName: string, argsStr: string, targetVar?: string): boolean => {
        let funcLine = lines.findIndex(l => functionNameOf(l) === funcName);
        if (funcLine === -1) funcLine = lines.findIndex((l, j) => l.includes(`${funcName}(`) && !l.includes(';') && j !== currentLine);
        if (funcLine === -1) return false;
        const params = splitTopLevel(lines[funcLine].match(/\((.*)\)/)?.[1] ?? '').filter(p => p && p !== 'void');
        const argVals = splitTopLevel(argsStr).map(a => {
          const v = /^\w+$/.test(a) ? findVar(a) : null;
          // Arrays are passed by their contents so the function can read a[i].
          return v && v.type === 'array' ? { value: v.value, array: true } : { value: evaluateExpression(a), array: false };
        });
        logMessage(targetVar ? `CALL: Evaluating '${funcName}' and assigning to '${targetVar}'.` : `CALL: Transferring control to '${funcName}'. Pushing frame.`);
        setReturnStack(prev => [...prev, { line: currentLine, swallowed, targetVar, funcLine }]);
        pushFrame(funcName);
        setStack(prev => {
          const next = [...prev], frame = next[next.length - 1];
          params.forEach((p, idx) => {
            const last = p.trim().split(/\s+/).pop() || '';
            const isArrayParam = /\[\s*\w*\s*\]$/.test(last) || Boolean(argVals[idx]?.array);
            const isPointerParam = !isArrayParam && (last.startsWith('*') || p.includes('*'));
            const cleanName = last.replace(/\*/g, '').replace(/\[.*\]$/, '').trim();
            frame.variables.push({
              id: Math.random().toString(), name: cleanName || `param_${idx}`,
              type: isArrayParam ? 'array' : isPointerParam ? 'pointer' : 'value',
              value: argVals[idx]?.value || '0', address: `0x${(parseInt(frame.id, 16) - (idx + 1) * 4).toString(16).toUpperCase()}`,
              size: isArrayParam || isPointerParam ? 8 : 4
            });
          });
          return next;
        });
        setCurrentLine(funcLine + 1);
        return true;
      };

      // `} else ...` reached by normal flow means the branch above already ran: skip the whole else chain.
      // (When the `if` above was false, the previous step jumped here on purpose and set pendingElseIf.)
      const elseMatch = line.match(/^\}?\s*else\b(.*)$/);
      if (elseMatch) {
        if (pendingElseIf === currentLine) {
          setPendingElseIf(null);
          line = elseMatch[1].trim();
        } else {
          let at = currentLine, end = -1;
          for (let guard = 0; guard < 100; guard++) {
            const elseCol = codeOf(lines[at]).search(/\belse\b/);
            const close = matchClose(lines, at, Math.max(elseCol, 0));
            if (!close) break;
            end = close.line;
            if (/^else\b/.test(codeOf(lines[close.line]).slice(close.col + 1).trim())) { at = close.line; continue; }
            let k = close.line + 1;
            while (k < lines.length && !codeOf(lines[k]).trim()) k++;
            if (k < lines.length && /^else\b/.test(codeOf(lines[k]).trim())) { at = k; continue; }
            break;
          }
          if (end !== -1) { setCurrentLine(end + 1); logMessage(`ELSE: An earlier branch ran, so this one is skipped.`); return; }
        }
      }

      const activeLoop = loopStack[loopStack.length - 1];
      if (line === '}' && activeLoop && currentLine === activeLoop.bodyEndLine) {
         if (activeLoop.type === 'for' && activeLoop.increment) execSimple(activeLoop.increment);
         setCurrentLine(activeLoop.startLine);
         logMessage(`${activeLoop.type.toUpperCase()}: Loop body end reached.${activeLoop.type === 'for' && activeLoop.increment ? ` Ran ${activeLoop.increment}.` : ''} Jumping to condition: (${activeLoop.condition})`);
         return;
      }

      // A `}` that closes an if / else / loop block (not a function) just moves on.
      const closingHeader = line === '}' ? headerLineOf(lines, findOpener(lines, currentLine)) : -1;
      if (line === '}' && closingHeader === -1) { setCurrentLine(prev => prev + swallowed); return; }
      const closesMain = closingHeader !== -1 && functionNameOf(lines[closingHeader]) === 'main';

      if (line === '}' || line.startsWith('return')) {
         if (returnStack.length > 0 && !closesMain) {
            const last = returnStack[returnStack.length - 1];
            // Leaving the function also leaves any loop that was running inside it.
            if (last.funcLine !== undefined) {
              const fEnd = matchClose(lines, last.funcLine);
              setLoopStack(prev => prev.filter(l => !(l.startLine > last.funcLine! && (!fEnd || l.startLine < fEnd.line))));
            }
            
            if (line.startsWith('return')) {
              const resMatch = line.match(/return\s+(.*)/);
              if (resMatch && last.targetVar) {
                 const returnValue = evaluateExpression(resMatch[1].replace(';', '').trim());
                 // We need to update the variable in the PARENT frame
                 setStack(prev => {
                   const next = [...prev];
                   if (next.length > 1) {
                     const callingFrame = next[next.length - 2];
                     const varName = last.targetVar!;
                     const vIdx = callingFrame.variables.findIndex(v => v.name === varName);
                     if (vIdx !== -1) {
                        callingFrame.variables[vIdx] = { ...callingFrame.variables[vIdx], value: returnValue };
                     } else {
                        // If it doesn't exist, we added it to the calling frame when the call was made, 
                        // but let's be safe and check globals too or just add it.
                        callingFrame.variables.push({
                           id: Math.random().toString(),
                           name: varName,
                           type: 'value',
                           value: returnValue,
                           address: `0x${(parseInt(callingFrame.id, 16) - callingFrame.variables.length * 4).toString(16).toUpperCase()}`,
                           size: 4
                        });
                     }
                   }
                   return next;
                 });
              }
            }
            
            setReturnStack(prev => prev.slice(0, -1)); popFrame(); setCurrentLine(last.line + last.swallowed);
            logMessage(`RETURN: Popping stack frame. Returning to line ${last.line + last.swallowed + 1}.`); return;
         } else if (line === '}' || (line.startsWith('return') && returnStack.length === 0)) {
            // main's closing brace, or a `return` in main, ends the program.
            const isEndOfMain = closesMain || line.startsWith('return');
            if (isEndOfMain) {
              setFinished(true);
              setCurrentLine(lines.length);
              logMessage("TERMINATE: Program finished. The stack and heap are shown as they were at the end."); 
              return; 
            } else {
              // Just a block closing brace, step over it
              setCurrentLine(prev => prev + swallowed);
              return;
            }
         }
      }

      if (!line || line.startsWith('#')) { 
        if (remainingInLine) {
          // If there's more on this line, we don't advance the physical line yet
          // Actually, this is complex with 'swallowed'. 
          // For now, simpler: we don't support multi-statements well, but we should at least advance.
        }
        setCurrentLine(prev => prev + swallowed); 
        return; 
      }

      // FLOW CONTROL: WHILE, IF, FOR (Moved for precedence)
      // FOR: `for (init; condition; increment) {` - init runs once, the condition is checked before
      // every pass, and the increment runs at the end of each pass (see the loop-end handling above).
      if (/^for\s*\(/.test(line)) {
        const header = statement.match(/^for\s*\((.*)\)\s*\{?\s*$/);
        const [init = '', cond = '', update = ''] = header ? splitTopLevel(header[1], ';') : [];
        const condition = cond.trim() || '1';
        const close = matchClose(lines, currentLine);
        if (!loopStack.find(l => l.startLine === currentLine)) {
          execSimple(init);
          setLoopStack(prev => [...prev, { type: 'for', startLine: currentLine, condition, increment: update.trim(), bodyEndLine: close ? close.line : -1 }]);
          logMessage(`FOR: Start${init.trim() ? ` (${init.trim()})` : ''}. Next: check ${condition}.`);
          return;
        }
        if (truthy(evaluateExpression(condition))) {
          setCurrentLine(currentLine + swallowed);
          logMessage(`FOR: ${condition} is TRUE. Running the loop body.`);
          return;
        }
        setLoopStack(prev => prev.filter(l => l.startLine !== currentLine));
        setCurrentLine(close ? close.line + 1 : currentLine + swallowed);
        logMessage(`FOR: Condition FALSE. Terminating loop sequence.`);
        return;
      }

      const flowMatch = line.match(/^(if|while)/);
      if (flowMatch) {
        const type = flowMatch[0];
        const condMatch = line.match(/\((.*)\)/);
        if (condMatch) {
          const condition = condMatch[1];
          const result = evaluateExpression(condition);
          // C-style truthiness: 0 is false, anything else is true.
          // Handle string results from evaluateExpression which might be "true", "false", "0", "123", etc.
          const isTruthy = result !== '0' && result !== 'false' && result !== '' && result !== 'null' && result !== 'undefined';

          if (type === 'if') {
             if (!isTruthy) {
                const close = codeOf(lines[currentLine]).includes('{') ? matchClose(lines, currentLine) : null;
                if (close) {
                  // Jump past the block; if an `else` / `else if` follows, go there instead.
                  const rest = codeOf(lines[close.line]).slice(close.col + 1).trim();
                  let target = close.line + 1, elseIf: number | null = null, toElse = false;
                  if (/^else\s+if\b/.test(rest)) { target = close.line; elseIf = close.line; }
                  else if (/^else\b/.test(rest)) { target = close.line + 1; toElse = true; }
                  else {
                    let k = close.line + 1;
                    while (k < lines.length && !codeOf(lines[k]).trim()) k++;
                    const nt = k < lines.length ? codeOf(lines[k]).trim() : '';
                    if (/^else\s+if\b/.test(nt)) { target = k; elseIf = k; }
                    else if (/^else\b/.test(nt)) { target = k + 1; toElse = true; }
                  }
                  setPendingElseIf(elseIf);
                  setCurrentLine(target);
                  logMessage(`IF: Condition FALSE. ${elseIf !== null ? 'Checking the else if.' : toElse ? 'Running the else block.' : 'Skipping block.'}`);
                  return;
                }
                // One-line body without braces: skip the next statement.
                setCurrentLine(currentLine + swallowed + (/\)\s*$/.test(statement) ? 1 : 0));
                logMessage(`IF: Condition FALSE. Skipping block.`);
                return;
             }
          } else if (type === 'while') {
             if (isTruthy) {
                if (!loopStack.find(l => l.startLine === currentLine)) {
                   let depth = 0, bodyEnd = -1;
                   for (let j = currentLine; j < lines.length; j++) {
                     depth += (lines[j].match(/\{/g) || []).length;
                     depth -= (lines[j].match(/\}/g) || []).length;
                     if (depth === 0 && j !== currentLine && lines[j].includes('}')) {
                       bodyEnd = j;
                       break;
                     }
                   }
                   setLoopStack(prev => [...prev, { 
                     type, 
                     startLine: currentLine, 
                     condition, 
                     bodyEndLine: bodyEnd 
                   }]);
                }
             } else {
                let depth = 0, skipTo = -1;
                for (let j = currentLine; j < lines.length; j++) {
                   depth += (lines[j].match(/\{/g) || []).length;
                   depth -= (lines[j].match(/\}/g) || []).length;
                   if (depth === 0 && j !== currentLine && lines[j].includes('}')) { skipTo = j; break; }
                }
                setLoopStack(prev => prev.filter(l => l.startLine !== currentLine));
                if (skipTo !== -1) { 
                  setCurrentLine(skipTo + 1); 
                  logMessage(`${type.toUpperCase()}: Condition FALSE. Terminating loop sequence.`); 
                  return; 
                }
             }
          }
        }
      }

      if ((line.includes('int ') || line.includes('void ') || line.includes('char ') || line.includes('float ') || line.includes('double ')) && line.includes('(') && line.includes(';') && !line.includes('=')) { setCurrentLine(prev => prev + swallowed); return; }

      if ((line.includes('int ') || line.includes('void ') || line.includes('char ') || line.includes('float ') || line.includes('double ')) && line.includes('(') && !line.includes(';') && !line.includes('=') && !lines[currentLine].includes('main(')) {
         let depth = 0, skipTo = -1;
         for (let j = currentLine; j < lines.length; j++) {
            if (lines[j].includes('{')) depth++; if (lines[j].includes('}')) depth--;
            if (depth === 0 && j !== currentLine && lines[j].includes('}')) { skipTo = j; break; }
         }
         if (skipTo !== -1) { setCurrentLine(skipTo + 1); logMessage(`SKIP: Function '${line.match(/\w+(?=\s*\()/)?.[0]}' body bypassed.`); return; }
      }

      const callMatch = line.match(/^(\w+)\s*\((.*)\)$/);
      if (callMatch && !line.match(/^(if|for|while|printf|scanf|malloc|free|return)/)) {
        const funcName = callMatch[1], argsStr = callMatch[2];
        if (callFunction(funcName, argsStr)) return;
        setErrors(prev => [...prev, { line: currentLine, message: `Undefined function: ${funcName}` }]); setIsAutoStepping(false); return;
      }

      if (line.match(/^(?!(?:while|if|for|else|switch|return))\w+\s*\(/)) {
        if (line.startsWith('printf')) {
          const match = line.match(/printf\s*\(\s*"([^"]*)"\s*(?:,\s*(.*))?\s*\)/);
          if (match) {
            let format = match[1];
            let argsStr = match[2] || "";
            
            let args: string[] = [];
            let currentArg = "";
            let depth = 0;
            for (let char of argsStr) {
               if (char === '(') depth++;
               else if (char === ')') depth--;
               if (char === ',' && depth === 0) {
                 args.push(currentArg.trim());
                 currentArg = "";
               } else {
                 currentArg += char;
               }
            }
            if (currentArg.trim()) args.push(currentArg.trim());

            const evaluatedArgs = args.map(a => evaluateExpression(a));
            
            let output = format.replace(/%%|%(?:\.(\d+))?(?:ll|l|h)?([diufcspx])/g, (m, prec, conv) => {
              if (m === '%%') return '%';
              const val = evaluatedArgs.shift();
              if (val === undefined) return m;

              const valStr = String(val);
              if (conv === 'f') {
                const num = parseFloat(valStr);
                const digits = prec !== undefined ? Number(prec) : 6;
                return isNaN(num) ? (0).toFixed(digits) : num.toFixed(digits);
              }
              if (conv === 'c') {
                return /^-?\d+$/.test(valStr) ? String.fromCharCode(Number(valStr)) : valStr.replace(/^'(.*)'$/, '$1');
              }
              if ((conv === 'd' || conv === 'i' || conv === 'u') && valStr.startsWith('0x')) {
                return parseInt(valStr, 16).toString();
              }
              if (conv === 'x' && /^-?\d+$/.test(valStr)) return Number(valStr).toString(16);
              return valStr;
            });
            logMessage(`STDOUT: ${output.replace(/\\n/g, '')}`, 'output');
          }
        } else if (line.startsWith('scanf')) {
          const match = line.match(/scanf\s*\(\s*"([^"]*)"\s*,\s*(.*)\s*\)/);
          if (match) {
            const formatStr = match[1];
            let targetName = match[2].trim();
            const type = formatStr.includes('%f') ? 'float' : 'int';
            
            if (targetName.startsWith('&')) {
              targetName = targetName.substring(1).trim();
            } else {
              // If targetName is a pointer, we should update what it points to
              const currentFrame = stack[stack.length - 1];
              const v = (currentFrame?.variables.find(v => v.name === targetName)) || globals.find(g => g.name === targetName);
              if (v && (v.type === 'pointer' || v.value.startsWith('0x'))) {
                targetName = '*' + targetName;
              }
            }

            setInputTarget({ name: targetName, type: type }); 
            setWasAutoStepping(isAutoStepping);
            setIsAwaitingInput(true); 
            setIsAutoStepping(false); 
            return;
          }
        } else if (line.includes('malloc')) {
          const mMatch = line.match(/(\w+)\s*=\s*(?:\(.*\))?malloc\s*\(([^)]+)\)/);
          if (mMatch) {
             const ptrName = mMatch[1], sizeExpr = mMatch[2];
             const size = parseInt(evaluateExpression(sizeExpr));
             const address = `0x${(0x1000 + heap.length * 0x100).toString(16).toUpperCase()}`;
             setHeap(prev => [...prev, { 
               id: Math.random().toString(), 
               address, 
               value: '0', 
               size,
               name: `heap_${address}`,
               type: 'struct',
               color: '#10b981'
             }]);
             updateOrAddVariable(ptrName, address, 'pointer');
             logMessage(`MALLOC: Allocated ${size} bytes at ${address} on the HEAP.`);
          }
        } else if (line.startsWith('free')) {
          const fMatch = line.match(/free\s*\(([^)]+)\)/);
          if (fMatch) {
            const ptrName = fMatch[1], addr = evaluateExpression(ptrName);
            setHeap(prev => prev.map(h => h.address === addr ? { ...h, freed: true } : h));
            logMessage(`FREE: Deallocated memory at ${addr}. Potential dangling pointers!`);
          }
        }
      } else if (line.startsWith('int ') || line.startsWith('char ') || line.startsWith('float ') || line.startsWith('double ') || (line.startsWith('struct ') && (!line.includes('{') || /^struct\s+\w+\s+\**\w+\s*=\s*\{/.test(line)))) {
        const typeMatch = line.match(/^(int|char|float|double|struct\s+\w+)\s+(.*)/);
        if (typeMatch) {
          const type = typeMatch[1], rest = typeMatch[2].replace(/;$/, '').trim();
          // A brace initializer like `{1, 2}` contains commas, so don't split declarations that have one.
          let jumped = false;
          (rest.includes('{') ? [rest] : splitTopLevel(rest)).forEach(part => {
             if (jumped) return;
             const vMatch = part.trim().match(/^(\**\w+)(?:\[(\w*)\])?(?:\s*=\s*(.*))?$/);
             if (vMatch) {
                const nameRest = vMatch[1], arrSize = vMatch[2], initial = vMatch[3];
                const isPointer = nameRest.includes('*');
                const name = nameRest.replace(/\*/g, '').trim();

                // `int total = sum(a, 4);` - declare the variable, then run the function and store its result.
                const callInit = initial && !isPointer && arrSize === undefined ? initial.trim().match(/^(\w+)\s*\((.*)\)$/) : null;
                if (callInit && !/^(malloc|calloc|sizeof|printf|scanf)$/.test(callInit[1]) && lines.some(l => functionNameOf(l) === callInit[1])) {
                  updateOrAddVariable(name, '0', type.startsWith('struct') ? 'struct' : 'value');
                  jumped = callFunction(callInit[1], callInit[2], name);
                  return;
                }

                // Arrays: `int a[4];`, `int a[] = {5, 2, 9, 1};`, `int a[4] = {1, 2};`
                if (arrSize !== undefined) {
                  const listMatch = initial ? initial.trim().match(/^\{(.*)\}$/) : null;
                  const vals = listMatch ? splitTopLevel(listMatch[1]).map(v => evaluateExpression(v)) : [];
                  let size = arrSize === '' ? vals.length : parseInt(arrSize);
                  if (!Number.isFinite(size)) size = parseInt(evaluateExpression(arrSize));
                  if (!Number.isFinite(size) || size < 0) size = vals.length;
                  updateOrAddVariable(name, arrayValue(Array.from({ length: size }, (_, k) => vals[k] ?? '0')), 'array');
                  return;
                }

                let initialValue = '0';
                const mallocInit = initial ? initial.trim().match(/^(?:\([^)]*\)\s*)?malloc\s*\((.*)\)$/) : null;
                const structInit = initial && type.startsWith('struct') && !isPointer ? initial.trim().match(/^\{(.*)\}$/) : null;
                if (mallocInit && isPointer && !arrSize) {
                  // `type *p = malloc(...)`: allocate a heap block and make p point to it.
                  const sizeArg = mallocInit[1].trim();
                  let size = parseInt(evaluateExpression(sizeArg));
                  if (!Number.isFinite(size)) {
                    const sm = sizeArg.match(/sizeof\s*\(\s*struct\s+(\w+)\s*\)/);
                    size = sm ? Math.max((structDefs[sm[1]] || []).length, 1) * 4 : 4;
                  }
                  const address = `0x${(0x1000 + heap.length * 0x100).toString(16).toUpperCase()}`;
                  setHeap(prev => [...prev, {
                    id: Math.random().toString(),
                    address,
                    value: '0',
                    size,
                    name: `heap_${address}`,
                    type: 'struct',
                    color: '#10b981'
                  }]);
                  updateOrAddVariable(name, address, 'pointer');
                  logMessage(`MALLOC: Allocated ${size} bytes at ${address} on the HEAP.`);
                  return;
                }
                if (structInit) {
                  // `struct P a = {1, 2};` - map the values onto the struct's fields in order.
                  const fields = structDefs[type.replace('struct', '').trim()] || [];
                  const values = structInit[1].split(',').map(v => v.trim()).filter(v => v.length > 0);
                  const parts2 = fields
                    .filter(f => !f.type.startsWith('struct'))
                    .map((f, idx) => `.${f.name}: ${values[idx] !== undefined ? evaluateExpression(values[idx]) : '0'}`);
                  initialValue = '{' + parts2.join(', ') + '}';
                } else if (initial && /^'(\\.|[^\\'])'$/.test(initial.trim())) {
                  // Keep a character literal quoted ('A'), so it stays a character when it is read back.
                  initialValue = initial.trim();
                } else if (initial) {
                  initialValue = evaluateExpression(initial);
                } else if (type.startsWith('struct')) {
                  const structName = type.replace('struct', '').trim();
                  const getFlattenedInit = (sName: string, prefix: string = ""): string => {
                    const fields = structDefs[sName] || [];
                    let resFields: string[] = [];
                    fields.forEach(f => {
                      const fullKey = prefix + "." + f.name;
                      if (f.type.startsWith('struct')) {
                        const nested = getFlattenedInit(f.type.replace('struct', '').trim(), fullKey);
                        resFields.push(nested.substring(1, nested.length - 1));
                      } else {
                        resFields.push(`${fullKey}: 0`);
                      }
                    });
                    return "{" + resFields.join(', ') + "}";
                  };
                  initialValue = getFlattenedInit(structName);
                }

                updateOrAddVariable(name, initialValue, isPointer ? 'pointer' : (type.startsWith('struct') ? 'struct' : 'value'));
             }
          });
          if (jumped) return;
        }
      } else if (/^(\+\+|--)\s*[\w.\[\]]+$|^[\w.\[\]]+\s*(\+\+|--)$|^[\w.\[\]]+\s*[+\-*/%]=/.test(line)) {
        // x++;  ++x;  x--;  x += 2;  a[i] *= 3;
        execSimple(line);
      } else if (line.match(/^[\w.\[\]*& \->+/%]+\s*=/)) {
        // `+`, `/` and `%` are allowed so index expressions like a[i + n] = x work.
        const parts = line.split('=');
        const varName = parts[0].trim();
        const rhs = parts.slice(1).join('=').trim();
        
        // Check if RHS is a function call: area = calculateAreaOfCircle(radius)
        const funcCallMatch = rhs.match(/^(\w+)\s*\((.*)\)$/);
        if (funcCallMatch && !rhs.match(/^(malloc|calloc|free|scanf|printf|sizeof)\b/)) {
           if (callFunction(funcCallMatch[1], funcCallMatch[2], varName)) return;
        }

        const value = evaluateExpression(rhs);
        assignTo(varName, value);
      }
      setCurrentLine(prev => prev + swallowed);
    } catch (e) {
      logMessage(`FATAL_ERROR: ${e instanceof Error ? e.message : String(e)}`);
      setIsAutoStepping(false);
    }
  }, [code, currentLine, stack, heap, globals, loopStack, returnStack, logMessage, evaluateExpression, pushFrame, popFrame, resetCompiler, updateOrAddVariable]);

  // ---- time travel -------------------------------------------------------
  const takeSnapshot = useCallback((): Snapshot => JSON.parse(JSON.stringify({
    stack, heap, globals, currentLine, history, loopStack, structDefs, returnStack, swallowedLines, errors, finished, pendingElseIf
  })), [stack, heap, globals, currentLine, history, loopStack, structDefs, returnStack, swallowedLines, errors, finished, pendingElseIf]);

  const restoreSnapshot = useCallback((s: Snapshot) => {
    const c: Snapshot = JSON.parse(JSON.stringify(s));
    setStack(c.stack);
    setHeap(c.heap);
    setGlobals(c.globals);
    setCurrentLine(c.currentLine);
    setHistory(c.history);
    setLoopStack(c.loopStack);
    setStructDefs(c.structDefs);
    setReturnStack(c.returnStack);
    setSwallowedLines(c.swallowedLines);
    setErrors(c.errors);
    setFinished(c.finished);
    setPendingElseIf(c.pendingElseIf ?? null);
    setIsAutoStepping(false);
    setIsAwaitingInput(false);
    setInputTarget(null);
    setUserInput("");
  }, []);

  // Jump to step k (0 = start of the recorded run). Works backwards and forwards.
  const goToStep = useCallback((k: number) => {
    const n = past.length;
    const target = Math.max(0, Math.min(k, n + future.length));
    if (target === n) return;
    if (target < n) {
      const toFuture = [...past.slice(target + 1), takeSnapshot()].reverse();
      setFuture(f => [...f, ...toFuture]);
      setPast(past.slice(0, target));
      restoreSnapshot(past[target]);
    } else {
      const m = target - n;
      const popped = future.slice(future.length - m).reverse(); // chronological order
      setPast([...past, takeSnapshot(), ...popped.slice(0, -1)]);
      setFuture(future.slice(0, future.length - m));
      restoreSnapshot(popped[popped.length - 1]);
    }
  }, [past, future, takeSnapshot, restoreSnapshot]);

  const lineCount = code.split('\n').length;
  const canStepForward = future.length > 0 || !(finished || (currentLine >= 0 && currentLine >= lineCount));

  // One forward step. Replays recorded states first (after stepping back), then runs for real.
  const stepForward = useCallback(() => {
    if (future.length > 0) { goToStep(past.length + 1); return; }
    if (currentLine === -1) { stepCodeCore(); return; } // first press only initialises the run
    if (finished || currentLine >= lineCount) { setIsAutoStepping(false); return; }
    setPast(p => [...p, takeSnapshot()].slice(-MAX_SNAPSHOTS));
    stepCodeCore();
  }, [future.length, past.length, goToStep, currentLine, finished, lineCount, takeSnapshot, stepCodeCore]);

  const stepBack = useCallback(() => goToStep(past.length - 1), [goToStep, past.length]);
  const lastLine = past.length > 0 ? past[past.length - 1].currentLine : -1;

  useEffect(() => {
    if (isAutoStepping && !isAwaitingInput) {
      stepTimerRef.current = setTimeout(stepForward, 600);
    } else if (stepTimerRef.current) {
      clearTimeout(stepTimerRef.current);
    }
    return () => { if (stepTimerRef.current) clearTimeout(stepTimerRef.current); };
  }, [isAutoStepping, isAwaitingInput, stepForward]);

  const handleInputSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (inputTarget && userInput) {
      updateOrAddVariable(inputTarget.name, userInput);
      logMessage(`STDIN: Received data for ${inputTarget.name} -> ${userInput}`);
      setIsAwaitingInput(false); 
      setUserInput(""); 
      setInputTarget(null); 
      setCurrentLine(prev => prev + absorbedLineCount());
      if (wasAutoStepping) {
        setIsAutoStepping(true);
      }
    }
  };

  const absorbedLineCount = () => swallowedLines;

  const runCode = () => { resetCompiler(); setIsAutoStepping(true); };

  const freeHeap = (id: string) => {
    setHeap(prev => prev.filter(obj => obj.id !== id));
    logMessage(`FREE: Memory at target address released.`);
  };

  return {
    stack, heap, globals, code, setCode, currentLine, history, isAutoStepping, setIsAutoStepping,
    isAwaitingInput, userInput, setUserInput, inputTarget, handleInputSubmit, runCode,
    stepCode: stepForward, stepBack, goToStep, canStepForward,
    stepIndex: past.length, totalSteps: past.length + future.length, finished, lastLine,
    resetCompiler, logEndRef, freeHeap
  };
}
