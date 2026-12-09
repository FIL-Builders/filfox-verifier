import * as path from "path";

/**
 * Represents a Solidity source file with its content
 */
interface SourceFile {
  content: string;
}

/**
 * A solc import remapping in the format `context:prefix=target`
 */
interface Remapping {
  context: string;
  prefix: string;
  target: string;
}

/**
 * Request structure for Filfox contract verification
 */
export interface VerificationRequest {
  address: string;
  language: string;
  compiler: string;
  optimize: boolean;
  optimizeRuns: number;
  sourceFiles: Record<string, SourceFile>;
  license: string;
  evmVersion: string;
  viaIR: boolean;
  libraries: string;
  metadata: any;
  optimizerDetails: string;
}

/**
 * Filfox verifier for Foundry projects
 *
 * Filfox compiles the submitted sources without import remappings. This
 * implementation walks the imports from the compilation target and sends
 * every source file under the name that solc asks for when it compiles
 * without remappings.
 */
export class FilfoxVerifier {
  private static readonly FILFOX_NETWORKS = {
    314: "https://filfox.info/api/v1/tools/verifyContract",
    314159: "https://calibration.filfox.info/api/v1/tools/verifyContract",
  };

  private baseUrl: string;
  private chainId: number;

  constructor(chainId: number) {
    this.baseUrl = FilfoxVerifier.FILFOX_NETWORKS[chainId];
    this.chainId = chainId;

    if (!this.baseUrl) {
      throw new Error(`Unsupported chain ID: ${chainId}`);
    }
  }

  /**
   * Verifies a contract on Filfox with optimized source file resolution
   */
  async verify(request: VerificationRequest): Promise<any> {
    try {
      const remappings = this.parseRemappings(
        request.metadata.settings.remappings
      );
      const entryFile = this.getCompilationTarget(request.metadata);
      const necessaryFiles = this.resolveNecessaryImports(
        entryFile,
        request.sourceFiles,
        remappings
      );

      const requestBody = {
        address: request.address,
        language: request.language,
        compiler: this.normalizeCompilerVersion(request.compiler),
        optimize: request.optimize,
        optimizeRuns: request.optimizeRuns,
        sourceFiles: necessaryFiles,
        license: request.license,
        evmVersion: request.evmVersion,
        viaIR: request.viaIR,
        libraries: request.libraries,
        metadata: "",
        optimizerDetails: request.optimizerDetails,
      };

      // Submit to Filfox API
      const response = await fetch(this.baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(requestBody),
      });

      const result = await response.json();

      return result;
    } catch (error: any) {
      console.error("Filfox verification failed:", error);
      return {
        errorCode: 8,
      };
    }
  }

  /**
   * Parses remapping strings in the format `context:prefix=target`
   */
  private parseRemappings(remappingsArray: string[] = []): Remapping[] {
    return remappingsArray.map((mapping: string) => {
      const equalsIndex = mapping.indexOf("=");
      if (equalsIndex === -1) {
        throw new Error(`Invalid remapping "${mapping}": missing "="`);
      }
      const contextAndPrefix = mapping.slice(0, equalsIndex);
      const colonIndex = contextAndPrefix.indexOf(":");
      return {
        context: colonIndex === -1 ? "" : contextAndPrefix.slice(0, colonIndex),
        prefix: contextAndPrefix.slice(colonIndex + 1).trim(),
        target: mapping.slice(equalsIndex + 1).trim(),
      };
    });
  }

  /**
   * Returns the source unit name of the contract being verified
   */
  private getCompilationTarget(metadata: any): string {
    const targets = Object.keys(metadata.settings.compilationTarget ?? {});
    if (targets.length !== 1) {
      throw new Error(
        `Expected exactly one compilation target in contract metadata, found ${targets.length}`
      );
    }
    return targets[0];
  }

  /**
   * Collects the sources reachable from the entry file, keyed by the names
   * solc resolves when it compiles them without remappings.
   *
   * Each file has two names. The real name is the source unit name solc used
   * when Foundry compiled the contract with remappings; it is the key in
   * `sourceFiles`. The sent name is the name Filfox's solc asks for: the
   * literal import path for a direct import like `@pdp/Foo.sol`, or the path
   * resolved against the importer's sent name for a relative import.
   */
  private resolveNecessaryImports(
    entryFile: string,
    sourceFiles: Record<string, SourceFile>,
    remappings: Remapping[]
  ): Record<string, SourceFile> {
    if (!sourceFiles[entryFile]) {
      throw new Error(
        `Source of the compilation target not found: ${entryFile}`
      );
    }

    let realNameBySentName = this.walkImports(
      entryFile,
      entryFile,
      sourceFiles,
      remappings
    );

    // When another file imports the entry file (for example through a
    // remapping), send the entry file under that name. Otherwise solc sees
    // two copies of the contract being verified.
    const importedEntryName = this.findSentNames(
      realNameBySentName,
      entryFile
    ).find((sentName) => sentName !== entryFile);
    if (importedEntryName) {
      realNameBySentName = this.walkImports(
        importedEntryName,
        entryFile,
        sourceFiles,
        remappings
      );
    }

    this.warnAboutNameMismatches(realNameBySentName, sourceFiles);

    const necessaryFiles: Record<string, SourceFile> = {};
    for (const [sentName, realName] of realNameBySentName) {
      necessaryFiles[sentName] = sourceFiles[realName];
    }
    return necessaryFiles;
  }

  /**
   * Follows the imports from the entry file and maps every sent name to its
   * real name
   */
  private walkImports(
    entrySentName: string,
    entryRealName: string,
    sourceFiles: Record<string, SourceFile>,
    remappings: Remapping[]
  ): Map<string, string> {
    const realNameBySentName = new Map<string, string>();
    const queue = [{ sentName: entrySentName, realName: entryRealName }];

    while (queue.length > 0) {
      const { sentName, realName } = queue.shift()!;

      const knownRealName = realNameBySentName.get(sentName);
      if (knownRealName !== undefined) {
        if (knownRealName !== realName) {
          throw new Error(
            `Cannot verify without remappings: "${sentName}" refers to both ` +
              `"${knownRealName}" and "${realName}"`
          );
        }
        continue;
      }

      const sourceFile = sourceFiles[realName];
      if (!sourceFile) {
        console.warn(
          `⚠️  Could not find source file ${realName} imported as ${sentName}`
        );
        continue;
      }

      realNameBySentName.set(sentName, realName);

      for (const importPath of this.extractImports(sourceFile.content)) {
        queue.push(
          this.resolveImport(importPath, sentName, realName, remappings)
        );
      }
    }

    return realNameBySentName;
  }

  private findSentNames(
    realNameBySentName: Map<string, string>,
    realName: string
  ): string[] {
    return [...realNameBySentName]
      .filter(([, candidate]) => candidate === realName)
      .map(([sentName]) => sentName);
  }

  /**
   * Warns about source files that will not compile the same way on Filfox:
   * files sent under more than one name, and compiled files never reached
   */
  private warnAboutNameMismatches(
    realNameBySentName: Map<string, string>,
    sourceFiles: Record<string, SourceFile>
  ): void {
    const reachedRealNames = new Set(realNameBySentName.values());

    for (const realName of reachedRealNames) {
      const sentNames = this.findSentNames(realNameBySentName, realName);
      if (sentNames.length > 1) {
        console.warn(
          `⚠️  ${realName} is imported under several names (${sentNames.join(", ")}); ` +
            "Filfox compiles each name as a separate source file"
        );
      }
    }

    for (const realName of Object.keys(sourceFiles)) {
      if (!reachedRealNames.has(realName)) {
        console.warn(
          `⚠️  ${realName} was compiled but no import of it was found; it is not sent to Filfox`
        );
      }
    }
  }

  /**
   * Resolves an import to the name Filfox needs and the real source unit name
   */
  private resolveImport(
    importPath: string,
    importerSentName: string,
    importerRealName: string,
    remappings: Remapping[]
  ): { sentName: string; realName: string } {
    if (!this.isRelativeImport(importPath)) {
      return {
        sentName: importPath,
        realName: this.applyRemappings(
          importPath,
          importerRealName,
          remappings
        ),
      };
    }

    const realName = path.posix.join(
      path.posix.dirname(importerRealName),
      importPath
    );
    return {
      sentName: path.posix.join(
        path.posix.dirname(importerSentName),
        importPath
      ),
      realName: this.applyRemappings(realName, importerRealName, remappings),
    };
  }

  private isRelativeImport(importPath: string): boolean {
    return importPath.startsWith("./") || importPath.startsWith("../");
  }

  /**
   * Applies the remapping with the longest matching context, then the
   * longest matching prefix, as solc does
   */
  private applyRemappings(
    importPath: string,
    importerRealName: string,
    remappings: Remapping[]
  ): string {
    const [bestMatch] = remappings
      .filter(
        (remapping) =>
          importerRealName.startsWith(remapping.context) &&
          importPath.startsWith(remapping.prefix)
      )
      .sort(
        (a, b) =>
          b.context.length - a.context.length ||
          b.prefix.length - a.prefix.length
      );

    if (!bestMatch) {
      return importPath;
    }
    return bestMatch.target + importPath.slice(bestMatch.prefix.length);
  }

  /**
   * Extracts import statements from Solidity source code
   */
  private extractImports(content: string): string[] {
    const code = this.stripComments(content);
    const imports: string[] = [];
    const importRegexes = [
      /import\s+["']([^"']+)["']/g, // import "path"
      /import\s*\{[^}]*\}\s*from\s+["']([^"']+)["']/g, // import {Symbol} from "path"
      /import\s+\*\s+as\s+\w+\s+from\s+["']([^"']+)["']/g, // import * as Symbol from "path"
      /import\s+\w+\s+from\s+["']([^"']+)["']/g, // import Symbol from "path"
    ];

    for (const regex of importRegexes) {
      let match: RegExpExecArray | null;
      while ((match = regex.exec(code)) !== null) {
        const importPath = match[1];
        if (importPath && !imports.includes(importPath)) {
          imports.push(importPath);
        }
      }
    }

    return imports;
  }

  /**
   * Replaces comments with spaces, leaving string literals intact
   */
  private stripComments(content: string): string {
    return content.replace(
      /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
      (match, stringLiteral) => stringLiteral ?? " "
    );
  }

  /**
   * Ensures compiler version has 'v' prefix
   */
  private normalizeCompilerVersion(compiler: string): string {
    return compiler.includes("v") ? compiler : `v${compiler}`;
  }
}
