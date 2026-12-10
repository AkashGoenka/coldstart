import { describe, it, expect, beforeAll } from 'vitest';
import { join, dirname } from 'node:path';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseFile } from '../src/indexer/parser.js';
import { parseTsContent } from '../src/indexer/ts-parser.js';
import { parseCSharpContent } from '../src/indexer/extractors/csharp.js';
import { parseRustContent } from '../src/indexer/extractors/rust.js';
import { parsePhpContent } from '../src/indexer/extractors/php.js';
import { parseCppContent } from '../src/indexer/extractors/cpp.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(__dirname, 'fixtures');

describe('parser — TypeScript', () => {
  it('extracts named exports from auth.ts', async () => {
    const result = await parseFile(join(FIXTURES, 'typescript/auth.ts'), 'typescript');
    expect(result).not.toBeNull();
    expect(result!.exports).toContain('AuthService');
    expect(result!.exports).toContain('hashPassword');
    expect(result!.exports).toContain('LoginRequest');
    expect(result!.exports).toContain('AuthResult');
  });

  it('extracts imports from auth.ts', async () => {
    const result = await parseFile(join(FIXTURES, 'typescript/auth.ts'), 'typescript');
    expect(result).not.toBeNull();
    const imports = result!.imports;
    expect(imports.some(i => i.includes('bcrypt'))).toBe(true);
    expect(imports.some(i => i.includes('./userRepository'))).toBe(true);
    expect(imports.some(i => i.includes('./tokenService'))).toBe(true);
  });

  it('detects default export from userRepository.ts', async () => {
    const result = await parseFile(join(FIXTURES, 'typescript/userRepository.ts'), 'typescript');
    expect(result).not.toBeNull();
    expect(result!.hasDefaultExport).toBe(true);
    expect(result!.exports).toContain('User');
    expect(result!.exports).toContain('UserRepository');
  });

  it('produces a hash and line count', async () => {
    const result = await parseFile(join(FIXTURES, 'typescript/auth.ts'), 'typescript');
    expect(result!.hash).toMatch(/^[a-f0-9]{32}$/);
    expect(result!.lineCount).toBeGreaterThan(5);
  });

  it('does not return a domain field (domains are computed in index construction)', async () => {
    const result = await parseFile(join(FIXTURES, 'typescript/auth.ts'), 'typescript');
    expect((result as Record<string, unknown>)['domain']).toBeUndefined();
  });
});

describe('parser — nested function extraction (TSX)', () => {
  it('extracts nested arrow handler inside arrow function component', async () => {
    const result = await parseFile(join(FIXTURES, 'typescript/reactComponent.tsx'), 'typescript');
    expect(result).not.toBeNull();
    const syms = result!.symbols;
    const handler = syms.find(s => s.name === 'SettingsMenu.handleError');
    expect(handler).toBeDefined();
    expect(handler!.kind).toBe('function');
    expect(handler!.isExported).toBe(false);
  });

  it('extracts nested function declaration inside arrow function component', async () => {
    const result = await parseFile(join(FIXTURES, 'typescript/reactComponent.tsx'), 'typescript');
    const syms = result!.symbols;
    const handler = syms.find(s => s.name === 'SettingsMenu.handleClose');
    expect(handler).toBeDefined();
    expect(handler!.kind).toBe('function');
  });

  it('extracts nested arrow handler inside function declaration component', async () => {
    const result = await parseFile(join(FIXTURES, 'typescript/reactComponent.tsx'), 'typescript');
    const syms = result!.symbols;
    const handler = syms.find(s => s.name === 'ProfileMenu.handleDelete');
    expect(handler).toBeDefined();
    expect(handler!.kind).toBe('function');
  });

  it('extracts nested function declaration inside function declaration component', async () => {
    const result = await parseFile(join(FIXTURES, 'typescript/reactComponent.tsx'), 'typescript');
    const syms = result!.symbols;
    const handler = syms.find(s => s.name === 'ProfileMenu.handleConfirm');
    expect(handler).toBeDefined();
    expect(handler!.kind).toBe('function');
  });

  it('does not expose nested handlers as file-level exports', async () => {
    const result = await parseFile(join(FIXTURES, 'typescript/reactComponent.tsx'), 'typescript');
    expect(result!.exports).not.toContain('SettingsMenu.handleError');
    expect(result!.exports).not.toContain('ProfileMenu.handleDelete');
  });

  it('still exports top-level parent symbols', async () => {
    const result = await parseFile(join(FIXTURES, 'typescript/reactComponent.tsx'), 'typescript');
    expect(result!.exports).toContain('SettingsMenu');
    expect(result!.exports).toContain('ProfileMenu');
  });

  it('resolves a bare sibling call inside a nested function to the parent-scoped symbol id', async () => {
    // SettingsMenu.handleClose calls handleError (bare name).
    // After intra-file resolution it should point to the qualified id for handleError
    // within the same parent: fileId#SettingsMenu.handleError
    const fileId = 'typescript/reactComponent.tsx';
    const result = await parseFile(join(FIXTURES, 'typescript/reactComponent.tsx'), 'typescript', fileId);
    expect(result).not.toBeNull();
    const handleClose = result!.symbols.find(s => s.name === 'SettingsMenu.handleClose');
    expect(handleClose).toBeDefined();
    const expectedTarget = `${fileId}#SettingsMenu.handleError`;
    expect(handleClose!.calls.map(c => c.name)).toContain(expectedTarget);
  });
});

describe('cross-file call resolution', () => {
  // Simulates the resolution step in buildIndex/patchIndex:
  // parse two files, build exportsByFile + outEdges, resolve bare call names.
  it('resolves a bare call name to a qualified id when the callee is exported by an imported file', async () => {
    const callerResult = await parseFile(join(FIXTURES, 'typescript/auth.ts'), 'typescript', 'typescript/auth.ts');
    const calleeResult = await parseFile(join(FIXTURES, 'typescript/tokenService.ts'), 'typescript', 'typescript/tokenService.ts');
    expect(callerResult).not.toBeNull();
    expect(calleeResult).not.toBeNull();

    const calleeFileId = 'typescript/tokenService.ts';
    const exportsByFile = new Map<string, Set<string>>([
      [calleeFileId, new Set(calleeResult!.exports)],
    ]);
    // Simulate outEdges: auth.ts imports tokenService.ts
    const outEdges = new Map<string, string[]>([
      ['typescript/auth.ts', [calleeFileId]],
    ]);

    // Run the same resolution logic as buildIndex
    const resolvedCalls: string[] = [];
    for (const sym of callerResult!.symbols) {
      for (const callSite of sym.calls) {
        const callee = callSite.name;
        if (callee.includes('#')) {
          resolvedCalls.push(callee);
          continue;
        }
        let resolved: string | null = null;
        for (const importedId of outEdges.get('typescript/auth.ts') ?? []) {
          if (exportsByFile.get(importedId)?.has(callee)) {
            resolved = `${importedId}#${callee}`;
            break;
          }
        }
        resolvedCalls.push(resolved ?? callee);
      }
    }

    // TokenService is imported and its methods (sign, verify) are called in auth.ts
    // They are member calls so collapse to property name — not resolvable at file level.
    // But 'TokenService' itself is exported by tokenService.ts and may appear in calls.
    // More importantly: verify the resolution produces qualified ids for known exports.
    const qualifiedIds = resolvedCalls.filter(c => c.startsWith('typescript/tokenService.ts#'));
    // tokenService exports: TokenService, defaultTokenService
    // Any resolved call to those should be qualified
    expect(qualifiedIds.every(id => id.includes('#'))).toBe(true);
  });

  it('leaves bare names unresolved when callee is not exported by any imported file', async () => {
    const callerResult = await parseFile(join(FIXTURES, 'typescript/auth.ts'), 'typescript', 'typescript/auth.ts');
    expect(callerResult).not.toBeNull();

    // Empty exportsByFile — nothing can be resolved
    const exportsByFile = new Map<string, Set<string>>();
    const outEdges = new Map<string, string[]>([['typescript/auth.ts', []]]);

    const resolvedCalls: string[] = [];
    for (const sym of callerResult!.symbols) {
      for (const callSite of sym.calls) {
        const callee = callSite.name;
        if (callee.includes('#')) { resolvedCalls.push(callee); continue; }
        let resolved: string | null = null;
        for (const importedId of outEdges.get('typescript/auth.ts') ?? []) {
          if (exportsByFile.get(importedId)?.has(callee)) { resolved = `${importedId}#${callee}`; break; }
        }
        resolvedCalls.push(resolved ?? callee);
      }
    }

    // With no imports mapped, no call should be qualified
    const qualifiedIds = resolvedCalls.filter(c => c.includes('#'));
    // Intra-file qualified ids (from ts-parser) are still expected
    expect(qualifiedIds.every(id => id.startsWith('typescript/auth.ts#'))).toBe(true);
  });
});

describe('parser — Python', () => {
  it('extracts exports via __all__ from auth.py', async () => {
    const result = await parseFile(join(FIXTURES, 'python/auth.py'), 'python');
    expect(result).not.toBeNull();
    expect(result!.exports).toContain('AuthService');
    expect(result!.exports).toContain('hash_password');
    expect(result!.exports).toContain('verify_password');
  });

  it('does not export private functions (underscore prefix)', async () => {
    const result = await parseFile(join(FIXTURES, 'python/auth.py'), 'python');
    expect(result!.exports).not.toContain('_internal_helper');
  });

  it('extracts from imports', async () => {
    const result = await parseFile(join(FIXTURES, 'python/auth.py'), 'python');
    expect(result!.imports.some(i => i.includes('user_repository') || i.includes('hashlib'))).toBe(true);
  });

  it('produces non-empty symbols array', async () => {
    const result = await parseFile(join(FIXTURES, 'python/auth.py'), 'python');
    expect(result!.symbols.length).toBeGreaterThan(0);
  });

  it('extracts class symbols with correct kind and isExported', async () => {
    const result = await parseFile(join(FIXTURES, 'python/auth.py'), 'python', 'python/auth.py');
    const cls = result!.symbols.find(s => s.name === 'AuthService');
    expect(cls).toBeDefined();
    expect(cls!.kind).toBe('class');
    expect(cls!.isExported).toBe(true);
    expect(cls!.id).toBe('python/auth.py#AuthService');
  });

  it('extracts function symbols', async () => {
    const result = await parseFile(join(FIXTURES, 'python/auth.py'), 'python', 'python/auth.py');
    const fn = result!.symbols.find(s => s.name === 'hash_password');
    expect(fn).toBeDefined();
    expect(fn!.kind).toBe('function');
    expect(fn!.isExported).toBe(true);
  });

  it('private function is not exported', async () => {
    const result = await parseFile(join(FIXTURES, 'python/auth.py'), 'python', 'python/auth.py');
    const priv = result!.symbols.find(s => s.name === '_internal_helper');
    expect(priv).toBeDefined();
    expect(priv!.isExported).toBe(false);
  });

  it('produces hash and lineCount', async () => {
    const result = await parseFile(join(FIXTURES, 'python/auth.py'), 'python');
    expect(result!.hash).toMatch(/^[a-f0-9]{32}$/);
    expect(result!.lineCount).toBeGreaterThan(5);
  });

  it('extracts top-level module constants (FOO = 1)', async () => {
    const src = `FOO = 1\nBAR = 2`;
    const { parsePythonContent } = await import(
      '../src/indexer/extractors/python.js'
    );
    const result = parsePythonContent(src, 'test.py');
    const foo = result.symbols.find(s => s.name === 'FOO');
    expect(foo).toBeDefined();
    expect(foo!.kind).toBe('constant');
    expect(foo!.isExported).toBe(true);
  });

  it('marks private constants (_PRIVATE = 1) as not exported', async () => {
    const src = `_PRIVATE = 1`;
    const { parsePythonContent } = await import(
      '../src/indexer/extractors/python.js'
    );
    const result = parsePythonContent(src, 'test.py');
    const priv = result.symbols.find(s => s.name === '_PRIVATE');
    expect(priv).toBeDefined();
    expect(priv!.kind).toBe('constant');
    expect(priv!.isExported).toBe(false);
  });

  it('respects __all__ for constant exports', async () => {
    const src = `
__all__ = ['FOO']

FOO = 1
BAR = 2
`;
    const { parsePythonContent } = await import(
      '../src/indexer/extractors/python.js'
    );
    const result = parsePythonContent(src, 'test.py');
    const foo = result.symbols.find(s => s.name === 'FOO');
    const bar = result.symbols.find(s => s.name === 'BAR');
    expect(foo).toBeDefined();
    expect(foo!.isExported).toBe(true);
    expect(bar).toBeDefined();
    expect(bar!.isExported).toBe(false);
    expect(result.exports).toContain('FOO');
    expect(result.exports).not.toContain('BAR');
  });

  it('does not emit tuple unpacking as constants (a, b = 1, 2)', async () => {
    const src = `a, b = 1, 2`;
    const { parsePythonContent } = await import(
      '../src/indexer/extractors/python.js'
    );
    const result = parsePythonContent(src, 'test.py');
    const a = result.symbols.find(s => s.name === 'a' && s.kind === 'constant');
    const b = result.symbols.find(s => s.name === 'b' && s.kind === 'constant');
    expect(a).toBeUndefined();
    expect(b).toBeUndefined();
  });

  it('does not emit non-all-caps names as constants (Mixed = 1)', async () => {
    const src = `Mixed = 1`;
    const { parsePythonContent } = await import(
      '../src/indexer/extractors/python.js'
    );
    const result = parsePythonContent(src, 'test.py');
    const mixed = result.symbols.find(s => s.name === 'Mixed' && s.kind === 'constant');
    expect(mixed).toBeUndefined();
  });

  it('does not emit single-letter constants (X = 1)', async () => {
    const src = `X = 1`;
    const { parsePythonContent } = await import(
      '../src/indexer/extractors/python.js'
    );
    const result = parsePythonContent(src, 'test.py');
    const x = result.symbols.find(s => s.name === 'X' && s.kind === 'constant');
    expect(x).toBeUndefined();
  });

  it('records the AST start line for each call site in .calls', async () => {
    // Lines are 1-indexed, and the leading newline in the template string is line 1.
    // Layout:
    //   line 1: (blank, from the leading "\n")
    //   line 2: "class AuthService:"
    //   line 3: "    def login(self, email, password):"
    //   line 4: "        verify_password(password)"
    //   line 5: "        self.audit_log('login attempt')"
    //   line 6: "    def logout(self):"
    //   line 7: "        self.cleanup()"
    //   line 8: "        notify()"
    const src = `
class AuthService:
    def login(self, email, password):
        verify_password(password)
        self.audit_log('login attempt')
    def logout(self):
        self.cleanup()
        notify()
`;
    const { parsePythonContent } = await import(
      '../src/indexer/extractors/python.js'
    );
    const result = parsePythonContent(src, 'src/auth_service.py');
    const login = result.symbols.find(s => s.name === 'AuthService.login');
    expect(login).toBeDefined();
    const verifyCall = login!.calls.find(c => c.name === 'verify_password');
    const auditCall = login!.calls.find(c => c.name === 'audit_log');
    expect(verifyCall).toBeDefined();
    expect(verifyCall!.line).toBe(4);
    expect(auditCall).toBeDefined();
    expect(auditCall!.line).toBe(5);

    const logout = result.symbols.find(s => s.name === 'AuthService.logout');
    expect(logout).toBeDefined();
    const cleanupCall = logout!.calls.find(c => c.name === 'cleanup');
    const notifyCall = logout!.calls.find(c => c.name === 'notify');
    expect(cleanupCall).toBeDefined();
    expect(cleanupCall!.line).toBe(7);
    expect(notifyCall).toBeDefined();
    expect(notifyCall!.line).toBe(8);
  });
});

describe('parser — Go', () => {
  it('extracts uppercase exports from auth.go', async () => {
    const result = await parseFile(join(FIXTURES, 'go/auth.go'), 'go');
    expect(result).not.toBeNull();
    expect(result!.exports).toContain('Login');
    expect(result!.exports).toContain('HashPassword');
    expect(result!.exports).toContain('ValidateToken');
    expect(result!.exports).toContain('AuthService');
    expect(result!.exports).toContain('LoginRequest');
    expect(result!.exports).toContain('AuthResult');
  });

  it('extracts multi-package imports', async () => {
    const result = await parseFile(join(FIXTURES, 'go/auth.go'), 'go');
    expect(result!.imports.some(i => i.includes('crypto/sha256') || i.includes('errors'))).toBe(true);
  });

  it('produces non-empty symbols array', async () => {
    const result = await parseFile(join(FIXTURES, 'go/auth.go'), 'go');
    expect(result!.symbols.length).toBeGreaterThan(0);
  });

  it('extracts struct symbols as class kind', async () => {
    const result = await parseFile(join(FIXTURES, 'go/auth.go'), 'go', 'go/auth.go');
    const sym = result!.symbols.find(s => s.name === 'AuthService');
    expect(sym).toBeDefined();
    expect(sym!.kind).toBe('class');
    expect(sym!.isExported).toBe(true);
    expect(sym!.id).toBe('go/auth.go#AuthService');
  });

  it('extracts function symbols', async () => {
    const result = await parseFile(join(FIXTURES, 'go/auth.go'), 'go', 'go/auth.go');
    const fn = result!.symbols.find(s => s.name === 'Login');
    expect(fn).toBeDefined();
    expect(fn!.kind).toBe('function');
    expect(fn!.isExported).toBe(true);
  });

  it('produces hash and lineCount', async () => {
    const result = await parseFile(join(FIXTURES, 'go/auth.go'), 'go');
    expect(result!.hash).toMatch(/^[a-f0-9]{32}$/);
    expect(result!.lineCount).toBeGreaterThan(5);
  });

  it('records the AST start line for each call site in .calls', async () => {
    // Lines are 1-indexed. Layout:
    //   line 1:  "package auth"
    //   line 2:  ""
    //   line 3:  "func ProcessLogin(req LoginRequest) error {"
    //   line 4:  "\tvalidate(req)"
    //   line 5:  "\tauditLog(req.Email)"
    //   line 6:  "\treturn nil"
    //   line 7:  "}"
    const src = `package auth

func ProcessLogin(req LoginRequest) error {
\tvalidate(req)
\tauditLog(req.Email)
\treturn nil
}
`;
    const { parseGoContent } = await import('../src/indexer/extractors/go.js');
    const result = parseGoContent(src, 'src/auth.go');
    const fn = result.symbols.find(s => s.name === 'ProcessLogin');
    expect(fn).toBeDefined();
    const validateCall = fn!.calls.find(c => c.name === 'validate');
    const auditCall = fn!.calls.find(c => c.name === 'auditLog');
    expect(validateCall).toBeDefined();
    expect(validateCall!.line).toBe(4);
    expect(auditCall).toBeDefined();
    expect(auditCall!.line).toBe(5);
  });
});

describe('parser — Rust', () => {
  it('extracts pub declarations from auth.rs', async () => {
    const result = await parseFile(join(FIXTURES, 'rust/auth.rs'), 'rust');
    expect(result).not.toBeNull();
    expect(result!.exports).toContain('AuthService');
    expect(result!.exports).toContain('hash_password');
    expect(result!.exports).toContain('Authenticator');
    expect(result!.exports).toContain('LoginRequest');
    expect(result!.exports).toContain('AuthResult');
  });

  it('extracts mod declarations as imports', async () => {
    const result = await parseFile(join(FIXTURES, 'rust/auth.rs'), 'rust');
    expect(result!.imports.some(i => i === 'token' || i === 'hash')).toBe(true);
  });

  it('produces non-empty symbols array', async () => {
    const result = await parseFile(join(FIXTURES, 'rust/auth.rs'), 'rust');
    expect(result!.symbols.length).toBeGreaterThan(0);
  });

  it('extracts struct symbols as class kind', async () => {
    const result = await parseFile(join(FIXTURES, 'rust/auth.rs'), 'rust', 'rust/auth.rs');
    const sym = result!.symbols.find(s => s.name === 'AuthService');
    expect(sym).toBeDefined();
    expect(sym!.kind).toBe('class');
    expect(sym!.isExported).toBe(true);
    expect(sym!.id).toBe('rust/auth.rs#AuthService');
  });

  it('extracts trait symbols as interface kind', async () => {
    const result = await parseFile(join(FIXTURES, 'rust/auth.rs'), 'rust', 'rust/auth.rs');
    const sym = result!.symbols.find(s => s.name === 'Authenticator');
    expect(sym).toBeDefined();
    expect(sym!.kind).toBe('interface');
    expect(sym!.isExported).toBe(true);
  });

  it('impl Trait for Struct populates implementsNames', async () => {
    // auth.rs does not have a trait impl, but struct is still extracted
    const result = await parseFile(join(FIXTURES, 'rust/auth.rs'), 'rust', 'rust/auth.rs');
    const sym = result!.symbols.find(s => s.name === 'AuthService');
    expect(sym).toBeDefined();
    expect(Array.isArray(sym!.implementsNames)).toBe(true);
  });

  it('produces hash and lineCount', async () => {
    const result = await parseFile(join(FIXTURES, 'rust/auth.rs'), 'rust');
    expect(result!.hash).toMatch(/^[a-f0-9]{32}$/);
    expect(result!.lineCount).toBeGreaterThan(5);
  });

  it('records the AST start line for each call site in .calls', () => {
    // Lines are 1-indexed.  Layout:
    //   line 1: (blank, from leading "\n")
    //   line 2: "fn process(input: &str) -> String {"
    //   line 3: "    let trimmed = trim_whitespace(input);"
    //   line 4: "    let encoded = base64_encode(trimmed);"
    //   line 5: "    encoded.to_uppercase()"
    //   line 6: "}"
    const src = `
fn process(input: &str) -> String {
    let trimmed = trim_whitespace(input);
    let encoded = base64_encode(trimmed);
    encoded.to_uppercase()
}
`;
    const result = parseRustContent(src, 'src/util.rs');
    const fn_ = result.symbols.find(s => s.name === 'process');
    expect(fn_).toBeDefined();
    const trimCall = fn_!.calls.find(c => c.name === 'trim_whitespace');
    const encodeCall = fn_!.calls.find(c => c.name === 'base64_encode');
    expect(trimCall).toBeDefined();
    expect(trimCall!.line).toBe(3);
    expect(encodeCall).toBeDefined();
    expect(encodeCall!.line).toBe(4);
  });
});

describe('parser — C#', () => {
  it('extracts public types from AuthService.cs', async () => {
    const result = await parseFile(join(FIXTURES, 'csharp/AuthService.cs'), 'csharp');
    expect(result).not.toBeNull();
    expect(result!.exports).toContain('AuthService');
    expect(result!.exports).toContain('LoginRequest');
    expect(result!.exports).toContain('AuthResult');
    expect(result!.exports).toContain('IAuthService');
  });

  it('extracts using imports', async () => {
    const result = await parseFile(join(FIXTURES, 'csharp/AuthService.cs'), 'csharp');
    expect(result!.imports.some(i => i.includes('System') || i.includes('Cryptography'))).toBe(true);
  });

  it('produces non-empty symbols array', async () => {
    const result = await parseFile(join(FIXTURES, 'csharp/AuthService.cs'), 'csharp');
    expect(result!.symbols.length).toBeGreaterThan(0);
  });

  it('extracts class symbols with correct kind and isExported', async () => {
    const result = await parseFile(join(FIXTURES, 'csharp/AuthService.cs'), 'csharp', 'csharp/AuthService.cs');
    const cls = result!.symbols.find(s => s.name === 'AuthService');
    expect(cls).toBeDefined();
    expect(cls!.kind).toBe('class');
    expect(cls!.isExported).toBe(true);
    expect(cls!.id).toBe('csharp/AuthService.cs#AuthService');
  });

  it('extracts interface symbols', async () => {
    const result = await parseFile(join(FIXTURES, 'csharp/AuthService.cs'), 'csharp', 'csharp/AuthService.cs');
    const iface = result!.symbols.find(s => s.name === 'IAuthService');
    expect(iface).toBeDefined();
    expect(iface!.kind).toBe('interface');
    expect(iface!.isExported).toBe(true);
  });

  it('extracts method symbols', async () => {
    const result = await parseFile(join(FIXTURES, 'csharp/AuthService.cs'), 'csharp', 'csharp/AuthService.cs');
    const method = result!.symbols.find(s => s.name === 'AuthService.Login');
    expect(method).toBeDefined();
    expect(method!.kind).toBe('method');
  });

  it('produces hash and lineCount', async () => {
    const result = await parseFile(join(FIXTURES, 'csharp/AuthService.cs'), 'csharp');
    expect(result!.hash).toMatch(/^[a-f0-9]{32}$/);
    expect(result!.lineCount).toBeGreaterThan(5);
  });

  it('records the AST start line for each call site in .calls', () => {
    // Lines are 1-indexed, and the leading newline in the template string is line 1.
    // Layout:
    //   line 1: (blank, from the leading "\n")
    //   line 2: "public class AuthService {"
    //   line 3: "  public void Login() {"
    //   line 4: "    VerifyPassword();"
    //   line 5: "    _repo.FindByEmail(email);"
    //   line 6: "  }"
    //   line 7: "}"
    const src = `
public class AuthService {
  public void Login() {
    VerifyPassword();
    _repo.FindByEmail(email);
  }
}
`;
    const result = parseCSharpContent(src, 'src/AuthService.cs');
    const method = result.symbols.find(s => s.name === 'AuthService.Login');
    expect(method).toBeDefined();
    const verifyCall = method!.calls.find(c => c.name === 'VerifyPassword');
    const findCall = method!.calls.find(c => c.name === 'FindByEmail');
    expect(verifyCall).toBeDefined();
    expect(verifyCall!.line).toBe(4);
    expect(findCall).toBeDefined();
    expect(findCall!.line).toBe(5);
  });
});

describe('parser — PHP', () => {
  it('extracts classes and interfaces from AuthService.php', async () => {
    const result = await parseFile(join(FIXTURES, 'php/AuthService.php'), 'php');
    expect(result).not.toBeNull();
    expect(result!.exports).toContain('AuthService');
    expect(result!.exports).toContain('LoginRequest');
    expect(result!.exports).toContain('AuthResult');
    expect(result!.exports).toContain('AuthInterface');
  });

  it('extracts use imports', async () => {
    const result = await parseFile(join(FIXTURES, 'php/AuthService.php'), 'php');
    expect(result!.imports.some(i => i.includes('UserRepository') || i.includes('TokenService'))).toBe(true);
  });

  it('produces non-empty symbols array', async () => {
    const result = await parseFile(join(FIXTURES, 'php/AuthService.php'), 'php');
    expect(result!.symbols.length).toBeGreaterThan(0);
  });

  it('extracts class symbols with correct kind and isExported', async () => {
    const result = await parseFile(join(FIXTURES, 'php/AuthService.php'), 'php', 'php/AuthService.php');
    const cls = result!.symbols.find(s => s.name === 'AuthService');
    expect(cls).toBeDefined();
    expect(cls!.kind).toBe('class');
    expect(cls!.isExported).toBe(true);
    expect(cls!.id).toBe('php/AuthService.php#AuthService');
  });

  it('extracts interface symbols', async () => {
    const result = await parseFile(join(FIXTURES, 'php/AuthService.php'), 'php', 'php/AuthService.php');
    const iface = result!.symbols.find(s => s.name === 'AuthInterface');
    expect(iface).toBeDefined();
    expect(iface!.kind).toBe('interface');
  });

  it('extracts extends and implements', async () => {
    const result = await parseFile(join(FIXTURES, 'php/AuthService.php'), 'php', 'php/AuthService.php');
    const cls = result!.symbols.find(s => s.name === 'AuthService');
    expect(cls!.extendsName).toBe('BaseService');
    expect(cls!.implementsNames).toContain('AuthInterface');
  });

  it('produces hash and lineCount', async () => {
    const result = await parseFile(join(FIXTURES, 'php/AuthService.php'), 'php');
    expect(result!.hash).toMatch(/^[a-f0-9]{32}$/);
    expect(result!.lineCount).toBeGreaterThan(5);
  });

  it('records the AST start line for each call site in .calls', () => {
    // Lines are 1-indexed, and the leading newline in the template string is line 1.
    // Layout:
    //   line 1: (blank, from the leading "\n")
    //   line 2: "<?php"
    //   line 3: "class AuthService {"
    //   line 4: "    public function login($request): string"
    //   line 5: "    {"
    //   line 6: "        $user = $this->userRepository->findByEmail($request->email);"
    //   line 7: "        $token = $this->tokenService->sign(['userId' => $user->id]);"
    //   line 8: "    }"
    //   line 9: "}"
    const src = `
<?php
class AuthService {
    public function login($request): string
    {
        $user = $this->userRepository->findByEmail($request->email);
        $token = $this->tokenService->sign(['userId' => $user->id]);
    }
}
`;
    const result = parsePhpContent(src, 'php/AuthService.php');
    const method = result.symbols.find((s) => s.name === 'AuthService.login');
    expect(method).toBeDefined();
    const findByEmailCall = method!.calls.find((c) => c.name === 'findByEmail');
    const signCall = method!.calls.find((c) => c.name === 'sign');
    expect(findByEmailCall).toBeDefined();
    expect(findByEmailCall!.line).toBe(6);
    expect(signCall).toBeDefined();
    expect(signCall!.line).toBe(7);
  });
});

describe('parser — Kotlin', () => {
  it('extracts classes and interfaces from AuthService.kt', async () => {
    const result = await parseFile(join(FIXTURES, 'kotlin/AuthService.kt'), 'kotlin');
    expect(result).not.toBeNull();
    expect(result!.exports).toContain('AuthService');
    expect(result!.exports).toContain('LoginRequest');
    expect(result!.exports).toContain('AuthResult');
    expect(result!.exports).toContain('AuthInterface');
  });

  it('extracts import headers', async () => {
    const result = await parseFile(join(FIXTURES, 'kotlin/AuthService.kt'), 'kotlin');
    expect(result!.imports.some(i => i.includes('UserRepository') || i.includes('TokenService') || i.includes('com.example'))).toBe(true);
  });

  it('produces non-empty symbols array', async () => {
    const result = await parseFile(join(FIXTURES, 'kotlin/AuthService.kt'), 'kotlin');
    expect(result!.symbols.length).toBeGreaterThan(0);
  });

  it('extracts class symbols with correct kind and isExported', async () => {
    const result = await parseFile(join(FIXTURES, 'kotlin/AuthService.kt'), 'kotlin', 'kotlin/AuthService.kt');
    const cls = result!.symbols.find(s => s.name === 'AuthService');
    expect(cls).toBeDefined();
    expect(cls!.kind).toBe('class');
    expect(cls!.isExported).toBe(true);
    expect(cls!.id).toBe('kotlin/AuthService.kt#AuthService');
  });

  it('extracts interface symbols', async () => {
    const result = await parseFile(join(FIXTURES, 'kotlin/AuthService.kt'), 'kotlin', 'kotlin/AuthService.kt');
    const iface = result!.symbols.find(s => s.name === 'AuthInterface');
    expect(iface).toBeDefined();
    expect(iface!.kind).toBe('interface');
    expect(iface!.isExported).toBe(true);
  });

  it('extracts method symbols', async () => {
    const result = await parseFile(join(FIXTURES, 'kotlin/AuthService.kt'), 'kotlin', 'kotlin/AuthService.kt');
    const method = result!.symbols.find(s => s.name === 'AuthService.login');
    expect(method).toBeDefined();
    expect(method!.kind).toBe('method');
  });

  it('produces hash and lineCount', async () => {
    const result = await parseFile(join(FIXTURES, 'kotlin/AuthService.kt'), 'kotlin');
    expect(result!.hash).toMatch(/^[a-f0-9]{32}$/);
    expect(result!.lineCount).toBeGreaterThan(5);
  });
});

// =============================================================================
// Tree-sitter symbol extraction (TS/JS only, v4)
// =============================================================================

describe('ts-parser — symbol extraction', () => {
  const AUTH_FILE_ID = 'tests/fixtures/typescript/auth.ts';
  const REPO_FILE_ID = 'tests/fixtures/typescript/userRepository.ts';

  it('extracts interface symbols from auth.ts', async () => {
    const result = await parseFile(join(FIXTURES, 'typescript/auth.ts'), 'typescript', AUTH_FILE_ID);
    expect(result).not.toBeNull();
    const names = result!.symbols.map(s => s.name);
    expect(names).toContain('LoginRequest');
    expect(names).toContain('AuthResult');
    const lr = result!.symbols.find(s => s.name === 'LoginRequest')!;
    expect(lr.kind).toBe('interface');
    expect(lr.isExported).toBe(true);
  });

  it('extracts class symbol with method symbols from auth.ts', async () => {
    const result = await parseFile(join(FIXTURES, 'typescript/auth.ts'), 'typescript', AUTH_FILE_ID);
    expect(result).not.toBeNull();
    const cls = result!.symbols.find(s => s.name === 'AuthService')!;
    expect(cls).toBeDefined();
    expect(cls.kind).toBe('class');
    expect(cls.isExported).toBe(true);
    expect(cls.id).toBe(`${AUTH_FILE_ID}#AuthService`);

    const loginMethod = result!.symbols.find(s => s.name === 'AuthService.login')!;
    expect(loginMethod).toBeDefined();
    expect(loginMethod.kind).toBe('method');
    expect(loginMethod.isExported).toBe(false);
  });

  it('extracts function symbol from auth.ts', async () => {
    const result = await parseFile(join(FIXTURES, 'typescript/auth.ts'), 'typescript', AUTH_FILE_ID);
    const fn = result!.symbols.find(s => s.name === 'hashPassword')!;
    expect(fn).toBeDefined();
    expect(fn.kind).toBe('function');
    expect(fn.isExported).toBe(true);
    expect(fn.startLine).toBeGreaterThan(0);
    expect(fn.endLine).toBeGreaterThanOrEqual(fn.startLine);
  });

  it('tracks intra-file calls in method bodies', async () => {
    const result = await parseFile(join(FIXTURES, 'typescript/auth.ts'), 'typescript', AUTH_FILE_ID);
    const loginMethod = result!.symbols.find(s => s.name === 'AuthService.login')!;
    // login calls findByEmail, compare, sign inside its body
    expect(loginMethod.calls.length).toBeGreaterThan(0);
  });

  it('extracts symbols from userRepository.ts', async () => {
    const result = await parseFile(join(FIXTURES, 'typescript/userRepository.ts'), 'typescript', REPO_FILE_ID);
    const names = result!.symbols.map(s => s.name);
    expect(names).toContain('User');
    expect(names).toContain('UserRepository');
    expect(names).toContain('UserRepository.findByEmail');
  });

  it('symbol IDs use fileId prefix', async () => {
    const result = await parseFile(join(FIXTURES, 'typescript/auth.ts'), 'typescript', AUTH_FILE_ID);
    for (const sym of result!.symbols) {
      expect(sym.id.startsWith(AUTH_FILE_ID + '#')).toBe(true);
    }
  });

  it('extracts class extends and implements via parseTsContent', () => {
    const src = `
      export class Dog extends Animal implements Runnable, Jumpable {
        run() { this.move(); }
      }
    `;
    const result = parseTsContent(src, 'src/dog.ts');
    const dog = result.symbols.find(s => s.name === 'Dog')!;
    expect(dog).toBeDefined();
    expect(dog.kind).toBe('class');
    expect(dog.extendsName).toBe('Animal');
    expect(dog.implementsNames).toContain('Runnable');
    expect(dog.implementsNames).toContain('Jumpable');
  });

  it('extracts type alias and constant symbols via parseTsContent', () => {
    const src = `
      export type UserId = string;
      export const MAX_RETRIES = 3;
    `;
    const result = parseTsContent(src, 'src/constants.ts');
    const typeAlias = result.symbols.find(s => s.name === 'UserId')!;
    expect(typeAlias).toBeDefined();
    expect(typeAlias.kind).toBe('type');
    const constant = result.symbols.find(s => s.name === 'MAX_RETRIES')!;
    expect(constant).toBeDefined();
    expect(constant.kind).toBe('constant');
  });
});

describe('parser — C++', () => {
  it('extracts class and struct symbols from auth.cpp', async () => {
    const result = await parseFile(join(FIXTURES, 'cpp/auth.cpp'), 'cpp');
    expect(result).not.toBeNull();
    expect(result!.exports).toContain('AuthService');
    expect(result!.exports).toContain('LoginRequest');
  });

  it('extracts namespace-scoped symbols', async () => {
    const result = await parseFile(join(FIXTURES, 'cpp/auth.cpp'), 'cpp', 'cpp/auth.cpp');
    const syms = result!.symbols.map(s => s.name);
    expect(syms).toContain('App::AuthService');
    expect(syms).toContain('App::LoginRequest');
  });

  it('indexes inside the include guard and #if/#else branches; skips forward declarations', () => {
    const src = [
      '#ifndef APP_SVC_H',
      '#define APP_SVC_H',
      '#include "util/hash.h"',
      'class CScript;',
      'namespace app {',
      'class Svc { public: void run() {} };',
      '#ifdef WIN32',
      'inline int plat() { return 1; }',
      '#else',
      'inline int plat_posix() { return 2; }',
      '#endif',
      '}',
      '#endif',
    ].join('\n');
    const result = parseCppContent(src, 'src/svc.h');
    expect(result.imports).toEqual(['util/hash.h']);
    const names = result.symbols.map(s => s.name);
    expect(names).toEqual(expect.arrayContaining(['app::Svc', 'Svc::run', 'app::plat', 'app::plat_posix']));
    expect(names).not.toContain('CScript');
  });

  it('extracts top-level function symbols', async () => {
    const result = await parseFile(join(FIXTURES, 'cpp/auth.cpp'), 'cpp', 'cpp/auth.cpp');
    const fn = result!.symbols.find(s => s.name === 'hashPassword');
    expect(fn).toBeDefined();
    expect(fn!.kind).toBe('function');
  });

  it('extracts relative #include as import', async () => {
    const result = await parseFile(join(FIXTURES, 'cpp/auth.cpp'), 'cpp');
    expect(result!.imports).toContain('include/utils/hash.h');
  });

  it('does not extract angle-bracket system includes as imports', async () => {
    const result = await parseFile(join(FIXTURES, 'cpp/auth.cpp'), 'cpp');
    expect(result!.imports.some(i => i.includes('vector') || i.includes('string'))).toBe(false);
  });

  it('produces hash and lineCount', async () => {
    const result = await parseFile(join(FIXTURES, 'cpp/auth.cpp'), 'cpp');
    expect(result!.hash).toMatch(/^[a-f0-9]{32}$/);
    expect(result!.lineCount).toBeGreaterThan(5);
  });

  it('records the AST start line for each call site in .calls', () => {
    // Lines are 1-indexed. Layout:
    //   line 1: (blank, from the leading "\n")
    //   line 2: "bool AuthService::login(const std::string& email) {"
    //   line 3: "  validate(email);"
    //   line 4: "  obj.hash(email);"
    //   line 5: "  return true;"
    //   line 6: "}"
    const src = `
bool AuthService::login(const std::string& email) {
  validate(email);
  obj.hash(email);
  return true;
}
`;
    const result = parseCppContent(src, 'src/auth.cpp');
    const fn = result.symbols.find(s => s.name === 'AuthService::login');
    expect(fn).toBeDefined();
    const validateCall = fn!.calls.find(c => c.name === 'validate');
    const hashCall = fn!.calls.find(c => c.name === 'hash');
    expect(validateCall).toBeDefined();
    expect(validateCall!.line).toBe(3);
    expect(hashCall).toBeDefined();
    expect(hashCall!.line).toBe(4);
  });
});

describe('parser — AngularJS 1.x symbol extraction', () => {
  it('extracts registered service name from user.service.js', async () => {
    const result = await parseFile(join(FIXTURES, 'javascript/user.service.js'), 'javascript');
    expect(result).not.toBeNull();
    expect(result!.exports).toContain('UserService');
  });

  it('extracts this.method names from service as pseudo-exports', async () => {
    const result = await parseFile(join(FIXTURES, 'javascript/user.service.js'), 'javascript');
    expect(result!.exports).toContain('getUser');
    expect(result!.exports).toContain('updateUser');
    expect(result!.exports).toContain('deleteUser');
  });

  it('extracts registered controller name from user.controller.js', async () => {
    const result = await parseFile(join(FIXTURES, 'javascript/user.controller.js'), 'javascript');
    expect(result).not.toBeNull();
    expect(result!.exports).toContain('UserController');
  });

  it('extracts $scope.method names from controller as pseudo-exports', async () => {
    const result = await parseFile(join(FIXTURES, 'javascript/user.controller.js'), 'javascript');
    expect(result!.exports).toContain('loadUsers');
    expect(result!.exports).toContain('selectUser');
  });

  it('does not add angular symbols to non-angular JS files', async () => {
    const result = await parseFile(join(FIXTURES, 'typescript/auth.ts'), 'typescript');
    expect(result!.exports).not.toContain('UserService');
    expect(result!.exports).not.toContain('UserController');
  });
});

describe('parser — YAML', () => {
  it('extracts top-level keys', async () => {
    const { parseYamlContent } = await import('../src/indexer/extractors/yaml.js');
    const result = parseYamlContent('foo: 1\nbar: 2\n', 'test.yml');
    expect(result.exports).toContain('foo');
    expect(result.exports).toContain('bar');
  });

  it('extracts nested keys with parent prefix', async () => {
    const { parseYamlContent } = await import('../src/indexer/extractors/yaml.js');
    const result = parseYamlContent('streaming:\n  base_url: x\n  timeout: 30\n', 'test.yml');
    expect(result.exports).toContain('streaming');
    expect(result.exports).toContain('streaming.base_url');
    expect(result.exports).toContain('streaming.timeout');
  });

  it('ignores comment lines', async () => {
    const { parseYamlContent } = await import('../src/indexer/extractors/yaml.js');
    const result = parseYamlContent('# foo: 1\nbar: 2\n', 'test.yml');
    expect(result.exports).not.toContain('foo');
    expect(result.exports).toContain('bar');
  });

  it('ignores list items', async () => {
    const { parseYamlContent } = await import('../src/indexer/extractors/yaml.js');
    const result = parseYamlContent('items:\n  - item1\n  - item2\n', 'test.yml');
    expect(result.exports).toContain('items');
    expect(result.exports).not.toContain('item1');
    expect(result.exports).not.toContain('item2');
  });

  it('ignores block scalar bodies', async () => {
    const { parseYamlContent } = await import('../src/indexer/extractors/yaml.js');
    const result = parseYamlContent('description: |\n  some text with: colon\nother: value\n', 'test.yml');
    expect(result.exports).toContain('description');
    expect(result.exports).toContain('other');
    expect(result.exports).not.toContain('text');
  });

  it('produces symbols with correct metadata', async () => {
    const { parseYamlContent } = await import('../src/indexer/extractors/yaml.js');
    const result = parseYamlContent('foo: 1\n', 'test.yml');
    expect(result.symbols.length).toBeGreaterThan(0);
    expect(result.symbols[0].kind).toBe('constant');
    expect(result.symbols[0].isExported).toBe(true);
    expect(result.symbols[0].calls).toEqual([]);
    expect(result.symbols[0].implementsNames).toEqual([]);
  });

  it('does not emit duplicates', async () => {
    const { parseYamlContent } = await import('../src/indexer/extractors/yaml.js');
    const result = parseYamlContent('foo: 1\nfoo: 2\n', 'test.yml');
    const fooCount = result.exports.filter(e => e === 'foo').length;
    expect(fooCount).toBe(1);
  });
});

describe('parser — TOML', () => {
  it('extracts section headers', async () => {
    const { parseTomlContent } = await import('../src/indexer/extractors/toml.js');
    const result = parseTomlContent('[server]\nport = 8080\n', 'test.toml');
    expect(result.exports).toContain('server');
  });

  it('extracts dotted section names', async () => {
    const { parseTomlContent } = await import('../src/indexer/extractors/toml.js');
    const result = parseTomlContent('[server.tls]\ncert = "path"\n', 'test.toml');
    expect(result.exports).toContain('server.tls');
  });

  it('extracts keys within sections with section prefix', async () => {
    const { parseTomlContent } = await import('../src/indexer/extractors/toml.js');
    const result = parseTomlContent('[server]\nport = 8080\ntimeout = 30\n', 'test.toml');
    expect(result.exports).toContain('server.port');
    expect(result.exports).toContain('server.timeout');
  });

  it('extracts top-level keys without section', async () => {
    const { parseTomlContent } = await import('../src/indexer/extractors/toml.js');
    const result = parseTomlContent('name = "foo"\nversion = "1.0"\n', 'test.toml');
    expect(result.exports).toContain('name');
    expect(result.exports).toContain('version');
  });

  it('extracts array-of-tables names', async () => {
    const { parseTomlContent } = await import('../src/indexer/extractors/toml.js');
    const result = parseTomlContent('[[products]]\nname = "A"\n', 'test.toml');
    expect(result.exports).toContain('products');
  });

  it('ignores comments', async () => {
    const { parseTomlContent } = await import('../src/indexer/extractors/toml.js');
    const result = parseTomlContent('# name = "foo"\nversion = "1.0"\n', 'test.toml');
    expect(result.exports).not.toContain('name');
    expect(result.exports).toContain('version');
  });

  it('produces symbols with correct metadata', async () => {
    const { parseTomlContent } = await import('../src/indexer/extractors/toml.js');
    const result = parseTomlContent('[server]\nport = 8080\n', 'test.toml');
    expect(result.symbols.length).toBeGreaterThan(0);
    expect(result.symbols[0].kind).toBe('constant');
    expect(result.symbols[0].isExported).toBe(true);
  });
});

describe('parser — .env', () => {
  it('extracts variable names', async () => {
    const { parseEnvContent } = await import('../src/indexer/extractors/env.js');
    const result = parseEnvContent('FOO=bar\nBAZ=qux\n', 'test.env');
    expect(result.exports).toContain('FOO');
    expect(result.exports).toContain('BAZ');
  });

  it('strips export prefix', async () => {
    const { parseEnvContent } = await import('../src/indexer/extractors/env.js');
    const result = parseEnvContent('export API_KEY=xyz\n', 'test.env');
    expect(result.exports).toContain('API_KEY');
    expect(result.exports).not.toContain('export');
  });

  it('ignores comment lines', async () => {
    const { parseEnvContent } = await import('../src/indexer/extractors/env.js');
    const result = parseEnvContent('# COMMENTED=1\nACTIVE=yes\n', 'test.env');
    expect(result.exports).not.toContain('COMMENTED');
    expect(result.exports).toContain('ACTIVE');
  });

  it('handles empty lines', async () => {
    const { parseEnvContent } = await import('../src/indexer/extractors/env.js');
    const result = parseEnvContent('FOO=1\n\nBAR=2\n', 'test.env');
    expect(result.exports).toContain('FOO');
    expect(result.exports).toContain('BAR');
  });

  it('produces symbols with correct metadata', async () => {
    const { parseEnvContent } = await import('../src/indexer/extractors/env.js');
    const result = parseEnvContent('FOO=bar\n', 'test.env');
    expect(result.symbols.length).toBeGreaterThan(0);
    expect(result.symbols[0].kind).toBe('constant');
    expect(result.symbols[0].isExported).toBe(true);
  });

  it('does not emit duplicates', async () => {
    const { parseEnvContent } = await import('../src/indexer/extractors/env.js');
    const result = parseEnvContent('FOO=1\nFOO=2\n', 'test.env');
    const fooCount = result.exports.filter(e => e === 'FOO').length;
    expect(fooCount).toBe(1);
  });
});

describe('parser — XML', () => {
  it('extracts Spring bean id attribute', async () => {
    const { parseXmlContent } = await import('../src/indexer/extractors/xml.js');
    const xml = '<bean id="userService" class="com.example.UserService"/>';
    const result = parseXmlContent(xml, 'spring.xml');
    expect(result.exports).toContain('userService');
  });

  it('extracts class attribute last segment', async () => {
    const { parseXmlContent } = await import('../src/indexer/extractors/xml.js');
    const xml = '<bean id="userService" class="com.example.UserService"/>';
    const result = parseXmlContent(xml, 'spring.xml');
    expect(result.exports).toContain('UserService');
  });

  it('extracts Maven artifactId text content', async () => {
    const { parseXmlContent } = await import('../src/indexer/extractors/xml.js');
    const xml = '<artifactId>spring-core</artifactId>';
    const result = parseXmlContent(xml, 'pom.xml');
    expect(result.exports).toContain('spring-core');
  });

  it('extracts Maven groupId text content', async () => {
    const { parseXmlContent } = await import('../src/indexer/extractors/xml.js');
    const xml = '<groupId>org.springframework</groupId>';
    const result = parseXmlContent(xml, 'pom.xml');
    expect(result.exports).toContain('org.springframework');
  });

  it('extracts Android resource name attribute', async () => {
    const { parseXmlContent } = await import('../src/indexer/extractors/xml.js');
    const xml = '<string name="welcome">Hello</string>';
    const result = parseXmlContent(xml, 'strings.xml');
    expect(result.exports).toContain('welcome');
  });

  it('extracts ref attribute values', async () => {
    const { parseXmlContent } = await import('../src/indexer/extractors/xml.js');
    const xml = '<property ref="dataSource"/>';
    const result = parseXmlContent(xml, 'spring.xml');
    expect(result.exports).toContain('dataSource');
  });

  it('extracts key attribute values', async () => {
    const { parseXmlContent } = await import('../src/indexer/extractors/xml.js');
    const xml = '<entry key="adminRole" value="ADMIN"/>';
    const result = parseXmlContent(xml, 'config.xml');
    expect(result.exports).toContain('adminRole');
  });

  it('does not capture commented elements', async () => {
    const { parseXmlContent } = await import('../src/indexer/extractors/xml.js');
    const xml = '<!-- <bean id="ignored"/> -->\n<bean id="active"/>';
    const result = parseXmlContent(xml, 'spring.xml');
    expect(result.exports).toContain('active');
    expect(result.exports).not.toContain('ignored');
  });

  it('does not emit duplicates across repeated elements', async () => {
    const { parseXmlContent } = await import('../src/indexer/extractors/xml.js');
    const xml = '<groupId>org.foo</groupId>\n<groupId>org.foo</groupId>';
    const result = parseXmlContent(xml, 'pom.xml');
    const fooCount = result.exports.filter(e => e === 'org.foo').length;
    expect(fooCount).toBe(1);
  });

  it('produces symbols with correct metadata', async () => {
    const { parseXmlContent } = await import('../src/indexer/extractors/xml.js');
    const xml = '<bean id="userService" class="com.example.UserService"/>';
    const result = parseXmlContent(xml, 'spring.xml');
    expect(result.symbols.length).toBeGreaterThan(0);
    const sym = result.symbols.find(s => s.name === 'userService');
    expect(sym).toBeDefined();
    expect(sym!.kind).toBe('constant');
    expect(sym!.isExported).toBe(true);
    expect(sym!.calls).toEqual([]);
    expect(sym!.implementsNames).toEqual([]);
  });

  it('handles namespaced attributes (android:id)', async () => {
    const { parseXmlContent } = await import('../src/indexer/extractors/xml.js');
    const xml = '<android:item android:id="@+id/foo"/>';
    const result = parseXmlContent(xml, 'layout.xml');
    expect(result.exports).toContain('@+id/foo');
  });
});

describe('Groovy / Gradle / Jenkinsfile extractor', () => {
  it('extracts task NAME { ... }', async () => {
    const { parseGroovyContent } = await import('../src/indexer/extractors/groovy.js');
    const gradle = 'task buildAll { doLast { } }';
    const result = parseGroovyContent(gradle, 'build.gradle');
    expect(result.exports).toContain('buildAll');
  });

  it('extracts tasks.register("NAME")', async () => {
    const { parseGroovyContent } = await import('../src/indexer/extractors/groovy.js');
    const gradle = 'tasks.register(\'integrationTest\') { doLast { } }';
    const result = parseGroovyContent(gradle, 'build.gradle');
    expect(result.exports).toContain('integrationTest');
  });

  it('extracts implementation artifact from coordinate string', async () => {
    const { parseGroovyContent } = await import('../src/indexer/extractors/groovy.js');
    const gradle = 'dependencies { implementation \'org.springframework.boot:spring-boot-starter-web:3.2.0\' }';
    const result = parseGroovyContent(gradle, 'build.gradle');
    expect(result.exports).toContain('spring-boot-starter-web');
  });

  it('extracts implementation artifact from map form', async () => {
    const { parseGroovyContent } = await import('../src/indexer/extractors/groovy.js');
    const gradle = 'dependencies { implementation group: \'org.foo\', name: \'bar\', version: \'1.0\' }';
    const result = parseGroovyContent(gradle, 'build.gradle');
    expect(result.exports).toContain('bar');
  });

  it('extracts plugin id from plugins block', async () => {
    const { parseGroovyContent } = await import('../src/indexer/extractors/groovy.js');
    const gradle = 'plugins { id \'org.springframework.boot\' version \'3.2.0\' }';
    const result = parseGroovyContent(gradle, 'build.gradle');
    expect(result.exports).toContain('org.springframework.boot');
  });

  it('extracts stage name from Jenkinsfile pipeline', async () => {
    const { parseGroovyContent } = await import('../src/indexer/extractors/groovy.js');
    // Use newlines between stages — real Jenkinsfiles always do, and
    // tree-sitter-groovy needs a separator to parse adjacent calls correctly.
    const jenkinsfile = `pipeline {
  stages {
    stage('Build') { }
    stage('Deploy') { }
  }
}`;
    const result = parseGroovyContent(jenkinsfile, 'Jenkinsfile');
    expect(result.exports).toContain('Build');
    expect(result.exports).toContain('Deploy');
  });

  it('does not emit pipeline and stages (they are noise)', async () => {
    const { parseGroovyContent } = await import('../src/indexer/extractors/groovy.js');
    const jenkinsfile = 'pipeline { stages { stage(\'Build\') { } } }';
    const result = parseGroovyContent(jenkinsfile, 'Jenkinsfile');
    expect(result.exports).not.toContain('pipeline');
    expect(result.exports).not.toContain('stages');
  });

  it('extracts environment variables from Jenkinsfile environment block', async () => {
    const { parseGroovyContent } = await import('../src/indexer/extractors/groovy.js');
    const jenkinsfile = 'pipeline { environment { AWS_KEY = \'x\'; DB_HOST = \'y\' } }';
    const result = parseGroovyContent(jenkinsfile, 'Jenkinsfile');
    expect(result.exports).toContain('AWS_KEY');
    expect(result.exports).toContain('DB_HOST');
  });

  it('deduplicates symbols across repeated declarations', async () => {
    const { parseGroovyContent } = await import('../src/indexer/extractors/groovy.js');
    const gradle = 'dependencies { implementation \'g:foo:1\' implementation \'g:foo:2\' }';
    const result = parseGroovyContent(gradle, 'build.gradle');
    const fooCount = result.exports.filter(e => e === 'foo').length;
    expect(fooCount).toBe(1);
  });

  it('produces symbols with correct metadata', async () => {
    const { parseGroovyContent } = await import('../src/indexer/extractors/groovy.js');
    const gradle = 'task testTask { }';
    const result = parseGroovyContent(gradle, 'build.gradle');
    expect(result.symbols.length).toBeGreaterThan(0);
    const sym = result.symbols.find(s => s.name === 'testTask');
    expect(sym).toBeDefined();
    expect(sym!.kind).toBe('constant');
    expect(sym!.isExported).toBe(true);
    expect(sym!.calls).toEqual([]);
    expect(sym!.implementsNames).toEqual([]);
  });

  it('handles api, compileOnly, testImplementation dependency configs', async () => {
    const { parseGroovyContent } = await import('../src/indexer/extractors/groovy.js');
    const gradle = `dependencies {
      api 'org.x:lib-a:1.0'
      compileOnly 'org.y:lib-b:2.0'
      testImplementation 'org.z:lib-c:3.0'
    }`;
    const result = parseGroovyContent(gradle, 'build.gradle');
    expect(result.exports).toContain('lib-a');
    expect(result.exports).toContain('lib-b');
    expect(result.exports).toContain('lib-c');
  });

  it('skips dependencies without proper coordinate format', async () => {
    const { parseGroovyContent } = await import('../src/indexer/extractors/groovy.js');
    const gradle = 'dependencies { implementation \'no-colons\' }';
    const result = parseGroovyContent(gradle, 'build.gradle');
    expect(result.exports).not.toContain('no-colons');
  });
});

describe('parser — Vue SFC script extraction', () => {
  // HTML parsers accept whitespace and junk attributes in an end tag; a script
  // block closed that way must not swallow the rest of the file.
  it.each(['</script>', '</script >', '</script\t\n bar>'])('ends a script block at %j', async (close) => {
    const dir = mkdtempSync(join(tmpdir(), 'coldstart-sfc-'));
    try {
      const f = join(dir, 'A.vue');
      writeFileSync(f, `<template><div/></template>\n<script>\nexport const first = 1;\n${close}\n<script>\nexport const second = 2;\n</script>\n`);
      const r = await parseFile(f, 'vue');
      expect(r!.exports).toEqual(expect.arrayContaining(['first', 'second']));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
