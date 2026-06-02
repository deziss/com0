import { Project, SyntaxKind, CallExpression, Node } from 'ts-morph';
import { Client } from 'pg';
import path from 'path';
import fs from 'fs';

// Database connection URL from environment or hardcoded for local testing
const DB_URL = process.env.DATABASE_URL || 'postgresql://com0:com0@localhost:5435/com0';

function extractSqlStrings(node: Node): string[] {
  if (node.isKind(SyntaxKind.ParenthesizedExpression)) {
    return extractSqlStrings(node.getExpression());
  }
  if (node.isKind(SyntaxKind.ConditionalExpression)) {
    return [
      ...extractSqlStrings(node.getWhenTrue()),
      ...extractSqlStrings(node.getWhenFalse()),
    ];
  }
  if (node.isKind(SyntaxKind.Identifier)) {
    const definitions = node.getSymbol()?.getDeclarations() ?? [];
    const varDecl = definitions.find(d => d.isKind(SyntaxKind.VariableDeclaration));
    if (varDecl && varDecl.isKind(SyntaxKind.VariableDeclaration)) {
      const initializer = varDecl.getInitializer();
      if (initializer) {
        return extractSqlStrings(initializer);
      }
    }
  }
  if (node.isKind(SyntaxKind.StringLiteral) || node.isKind(SyntaxKind.NoSubstitutionTemplateLiteral)) {
    return [node.getLiteralText()];
  }
  if (node.isKind(SyntaxKind.TemplateExpression)) {
    // Replace template literal interpolation with spaces to preserve syntax validity
    return [node.getText().slice(1, -1).replace(/\$\{.*?\}/g, ' ')];
  }
  return [];
}

async function main() {
  console.log(`[Audit] Initializing database connection...`);
  const client = new Client({ connectionString: DB_URL });
  
  try {
    await client.connect();
    console.log(`[Audit] Connected to database.`);
  } catch (err) {
    console.error(`[Audit] Failed to connect to DB:`, err);
    process.exit(1);
  }

  const project = new Project({
    tsConfigFilePath: path.join(__dirname, '../services/control-plane/tsconfig.json'),
  });

  const sourceFiles = project.getSourceFiles();
  console.log(`[Audit] Analyzing ${sourceFiles.length} source files for raw SQL queries...`);

  let totalQueries = 0;
  let failedQueries = 0;

  for (const sourceFile of sourceFiles) {
    const callExpressions = sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression);

    for (const callExpr of callExpressions) {
      const expr = callExpr.getExpression();
      const methodName = expr.getLastChild()?.getText();

      if (methodName === '$queryRawUnsafe' || methodName === '$executeRawUnsafe') {
        const args = callExpr.getArguments();
        if (args.length === 0) continue;

        const sqlStrings = extractSqlStrings(args[0]);
        if (sqlStrings.length === 0) {
          console.warn(`[Warning] Could not parse SQL argument dynamically at ${sourceFile.getFilePath()}:${callExpr.getStartLineNumber()}`);
          continue;
        }

        for (const sqlString of sqlStrings) {
          totalQueries++;
          // Replace positional parameters like $1, $2 with NULL for the EXPLAIN test
          let explainSql = sqlString.replace(/\$\d+/g, 'null');
          
          try {
            await client.query(`EXPLAIN ${explainSql}`);
          } catch (err: any) {
            failedQueries++;
            console.log('\n----------------------------------------');
            console.log(`❌ ERROR in ${path.relative(process.cwd(), sourceFile.getFilePath())}:${callExpr.getStartLineNumber()}`);
            console.log(`   Message: ${err.message}`);
            console.log(`   Query:   ${sqlString.substring(0, 200).replace(/\n/g, ' ')}...`);
          }
        }
      }
    }
  }

  await client.end();
  console.log('\n========================================');
  console.log(`[Audit] Complete. Scanned ${totalQueries} queries. Failed: ${failedQueries}`);
  
  if (failedQueries > 0) {
    process.exit(1);
  }
}

main().catch(console.error);
