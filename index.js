'use strict';

const chalk = require('chalk');
const { join, dirname, basename } = require('path');
const { rename, readdir, rm, readFile, writeFile, unlink } = require('fs/promises');
const replace = require('replace');
const sh = require('spawn-please');
const ejs = require('ejs');
const prompts = require('prompts');

const TEMPLATE_STR = 'ocboilerplate';
const REMOTE_REPO = `git@ssh.dev.azure.com:v3/guestlinelabs/Search/${TEMPLATE_STR}`;
const ARGUMENTS_FILE = 'arguments.json';

/**
 * Conditional file/directory marker pattern.
 * Matches: __featureName__filename or __featureName__dirname
 * Captures: featureName, rest of the name
 */
const CONDITIONAL_PATTERN = /^__(\w+)__(.+)$/;

const removeFolder = (dirPath) => rm(dirPath, { recursive: true, force: true });

const noop = () => {};
const emptyLogger = {
  log: noop,
  info: noop,
  warn: noop,
  error: noop
};

async function hasSshAccess(remote) {
  try {
    const res = await sh(`git ls-remote ${remote}`);
    return res.code === 0;
  } catch {
    return false;
  }
}

function isRemoteSsh(remote) {
  return remote.includes('git@ssh');
}

async function cleanPackageJson(pkgPath) {
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  pkg.description = '';
  pkg.author = '';

  await writeFile(pkgPath, JSON.stringify(pkg, null, 2));
}

/**
 * Loads arguments configuration from the cloned boilerplate's arguments.json file.
 * @param {string} boilerplatePath - Path to the cloned boilerplate folder
 * @returns {Promise<{arguments: Array, messages: Array}>} Object with argument configurations for prompts and conditional messages
 */
async function loadBoilerplateArguments(boilerplatePath) {
  const argsFilePath = join(boilerplatePath, ARGUMENTS_FILE);
  const content = await readFile(argsFilePath, 'utf8');
  const parsed = JSON.parse(content);
  return {
    arguments: parsed.arguments || [],
    messages: parsed.messages || []
  };
}

module.exports = async function createOc({
  componentName,
  remoteOriginOfRepo = REMOTE_REPO,
  branch = 'main',
  logger = emptyLogger,
  cwd = process.cwd()
}) {
  if (!componentName && typeof componentName !== 'string') {
    throw new Error('Invalid OC name');
  }
  logger.log('');

  if (isRemoteSsh(remoteOriginOfRepo)) {
    if (!(await hasSshAccess(remoteOriginOfRepo))) {
      logger.warn(
        chalk.yellow("It seems you don't have access to the remote repository of the template.")
      );
      logger.warn(chalk.yellow('Maybe you forgot to add your SSH keys to the repository?'));
      logger.log('');
      logger.warn(
        `${chalk.bold(
          'Information here'
        )}: https://git-scm.com/book/en/v2/Git-on-the-Server-Generating-Your-SSH-Public-Key`
      );
    }
  }

  const componentPath = join(cwd, componentName);
  const boilerplatePath = join(cwd, TEMPLATE_STR);

  logger.log(`Creating a new OC in ${chalk.green(componentPath)}`);
  await sh('git', ['clone', '--branch', branch, remoteOriginOfRepo], { cwd });

  // Load arguments and messages from cloned boilerplate and prompt user
  const { arguments: boilerplateArguments, messages: boilerplateMessages } =
    await loadBoilerplateArguments(boilerplatePath);
  const templateData = await prompts(boilerplateArguments);

  // Remove arguments.json from the cloned boilerplate (not needed in final project)
  await unlink(join(boilerplatePath, ARGUMENTS_FILE));

  logger.log('Renaming folders and files from the template.');
  await rename(boilerplatePath, componentPath);
  await removeFolder(join(componentPath, '.git'));
  // TODO: pick a template from templates folder, move it to the root, and then remove it
  //       For now just removing it (does not fail) so we can start adding templates there
  await removeFolder(join(componentPath, 'templates'));

  await processConditionalFiles(componentPath, templateData);
  await processEjsTemplates(componentPath, templateData);

  await cleanPackageJson(join(cwd, componentName, 'OpenComponents', TEMPLATE_STR, 'package.json'));
  await renameFilesAndFolders(componentPath, componentName);

  replace({
    regex: TEMPLATE_STR,
    replacement: componentName,
    paths: [componentPath],
    recursive: true,
    silent: true
  });

  logger.log('');
  logger.log(`All done! OC created at ${componentPath}`);
  logger.log('Start developing by typing:');
  logger.log('');
  logger.log(`  ${chalk.cyan('cd')} ${componentName}`);
  logger.log(`  ${chalk.cyan('npm start')}`);
  logger.log('');
  logger.log('Have fun!');

  // Log conditional messages based on accepted prompts
  const relevantMessages = boilerplateMessages.filter((msg) => templateData[msg.name]);
  if (relevantMessages.length > 0) {
    logger.log('');
    logger.log(chalk.bold('Notes:'));
    for (const msg of relevantMessages) {
      logger.log('');
      logger.log(chalk.yellow(msg.message));
    }
  }
};

const renameFilesAndFolders = async (dirPath, componentName) => {
  const paths = await readdir(dirPath, { withFileTypes: true });

  const dirs = [];

  for (const dirent of paths) {
    const currentPath = join(dirPath, dirent.name);
    let newPath = null;

    if (dirent.name.includes(TEMPLATE_STR)) {
      newPath = currentPath.replace(TEMPLATE_STR, componentName);
      await rename(currentPath, newPath);
    }

    if (dirent.isDirectory()) {
      dirs.push(renameFilesAndFolders(newPath ?? currentPath, componentName));
    }
  }

  return Promise.all(dirs);
};

const processConditionalFiles = async (dirPath, templateData) => {
  const paths = await readdir(dirPath, { withFileTypes: true });
  const dirs = [];

  for (const dirent of paths) {
    const currentPath = join(dirPath, dirent.name);
    const match = dirent.name.match(CONDITIONAL_PATTERN);

    if (match) {
      const [, featureName, restOfName] = match;
      const isEnabled = templateData[featureName];

      if (isEnabled) {
        // Rename to remove the conditional part
        const newPath = join(dirPath, restOfName);
        await rename(currentPath, newPath);

        if (dirent.isDirectory()) {
          dirs.push(processConditionalFiles(newPath, templateData));
        }
      } else {
        // Remove the file or folder
        await rm(currentPath, { recursive: true, force: true });
      }
    } else if (dirent.isDirectory()) {
      dirs.push(processConditionalFiles(currentPath, templateData));
    }
  }

  return Promise.all(dirs);
};

/**
 * Directories to ignore when processing EJS templates
 */
const IGNORED_DIRS = ['node_modules', '.git'];

/**
 * Recursively processes all *.ejs.* files in a directory.
 * For each *.ejs.* file: renders with templateData, saves to new file without the .ejs segment, removes original.
 */
const processEjsTemplates = async (dirPath, templateData) => {
  const paths = await readdir(dirPath, { withFileTypes: true });
  const promises = [];

  for (const dirent of paths) {
    const currentPath = join(dirPath, dirent.name);

    if (dirent.isDirectory()) {
      // Skip ignored directories
      if (IGNORED_DIRS.includes(dirent.name)) {
        continue;
      }
      promises.push(processEjsTemplates(currentPath, templateData));
    } else if (dirent.isFile() && dirent.name.includes('.ejs.')) {
      // Process *.ejs.* file
      promises.push(processEjsFile(currentPath, templateData));
    }
    // Skip non-*.ejs.* files
  }

  return Promise.all(promises);
};

/**
 * Processes a single *.ejs.* file: renders it, saves to new file without the .ejs segment, removes original.
 */
const processEjsFile = async (filePath, templateData) => {
  const content = await readFile(filePath, 'utf8');
  const rendered = ejs.render(content, templateData);

  const dirPath = dirname(filePath);
  const fileName = basename(filePath);
  const newFileName = fileName.replace('.ejs.', '.');
  const newFilePath = join(dirPath, newFileName);

  await writeFile(newFilePath, rendered, 'utf8');
  await unlink(filePath);
};
