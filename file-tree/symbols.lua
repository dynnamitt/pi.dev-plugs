-- symbols.lua — Extract symbols from the current buffer using neovim treesitter
-- Called as: nvim --headless --noplugin -n <file> -c "luafile <this_script>"
-- Outputs: JSON array of { name, kind, line } to stdout, then quits.

local ok, _ = pcall(function()
  local bufnr = 0

  -- Detect filetype (--noplugin skips ftplugin, but filetype detect still works)
  vim.cmd("filetype detect")
  local ft = vim.bo[bufnr].filetype
  if ft == "" then
    io.write("[]")
    return
  end

  -- Map filetype → treesitter language
  -- Fallback table for when nvim-treesitter isn't loaded (--noplugin)
  local ft_to_lang = {
    typescriptreact = "tsx",
    javascriptreact = "jsx",
    bash = "bash",
    zsh = "bash",
    sh = "bash",
    python = "python",
    javascript = "javascript",
    typescript = "typescript",
    rust = "rust",
    cpp = "cpp",
    ["c"] = "c",
    lua = "lua",
    go = "go",
    java = "java",
    ruby = "ruby",
    haskell = "haskell",
    ocaml = "ocaml",
    yaml = "yaml",
    json = "json",
    toml = "toml",
    html = "html",
    css = "css",
    vim = "vim",
    markdown = "markdown",
    xml = "xml",
    sql = "sql",
    zig = "zig",
    elixir = "elixir",
    erlang = "erlang",
    scala = "scala",
    dart = "dart",
    swift = "swift",
    kotlin = "kotlin",
    svelte = "svelte",
    vue = "vue",
    nix = "nix",
    r = "r",
  }
  local lang
  if vim.treesitter.language and vim.treesitter.language.get_lang then
    lang = vim.treesitter.language.get_lang(ft)
  end
  if not lang or lang == ft then
    lang = ft_to_lang[ft] or ft
  end

  -- Try to get a parser
  local parse_ok, parser = pcall(vim.treesitter.get_parser, bufnr, lang)
  if not parse_ok or not parser then
    io.write("[]")
    return
  end

  local trees = parser:parse()
  if not trees or #trees == 0 then
    io.write("[]")
    return
  end

  local root = trees[1]:root()
  local symbols = {}

  -- Node types that represent definitions, mapped to a human-readable kind
  local definition_types = {
    -- Functions
    function_declaration       = "fn",
    function_definition        = "fn",
    function_item              = "fn",
    function_expression        = "fn",
    arrow_function             = "fn",
    -- Methods
    method_declaration         = "method",
    method_definition          = "method",
    -- Classes
    class_declaration          = "class",
    class_definition           = "class",
    -- Structs
    struct_item                = "struct",
    struct_specifier           = "struct",
    -- Enums
    enum_item                  = "enum",
    enum_declaration           = "enum",
    enum_specifier             = "enum",
    -- Interfaces / Types
    interface_declaration      = "iface",
    type_alias_declaration     = "type",
    type_item                  = "type",
    -- Rust impl
    impl_item                  = "impl",
    -- Modules / Namespaces
    module_declaration         = "mod",
    namespace_definition       = "mod",
    -- Top-level variables / constants
    const_item                 = "const",
    static_item                = "static",
    export_statement           = "_skip", -- handled below
  }

  -- Child node types that typically hold the identifier name
  local id_types = {
    name = true,
    identifier = true,
    property_identifier = true,
    type_identifier = true,
    field_identifier = true,
  }

  --- Try to extract a name from a definition node
  local function get_name(node)
    for i = 0, node:named_child_count() - 1 do
      local child = node:named_child(i)
      if id_types[child:type()] then
        return vim.treesitter.get_node_text(child, bufnr)
      end
    end
    -- variable_declarator / const_spec pattern (JS/TS/Go)
    for i = 0, node:named_child_count() - 1 do
      local child = node:named_child(i)
      local ct = child:type()
      if ct == "variable_declarator" or ct == "const_spec" or ct == "short_var_declaration" then
        return get_name(child)
      end
    end
    return nil
  end

  --- Walk the tree up to a bounded depth
  local function visit(node, depth)
    if depth > 5 then return end

    local ntype = node:type()
    local kind  = definition_types[ntype]

    -- For export_statement, descend into the declaration child instead
    if kind == "_skip" then
      for i = 0, node:named_child_count() - 1 do
        visit(node:named_child(i), depth)
      end
      return
    end

    if kind then
      local name = get_name(node)
      -- Skip anonymous / destructured / bracket names
      if name and name ~= "" and not name:match("^[{%([]") then
        local row = node:start()
        table.insert(symbols, { name = name, kind = kind, line = row + 1 })
      end
    end

    for i = 0, node:named_child_count() - 1 do
      visit(node:named_child(i), depth + 1)
    end
  end

  visit(root, 0)

  -- Deduplicate by name+line (arrow fns inside variable_declarators can appear twice)
  local seen = {}
  local deduped = {}
  for _, s in ipairs(symbols) do
    local key = s.name .. ":" .. s.line
    if not seen[key] then
      seen[key] = true
      table.insert(deduped, s)
    end
  end

  io.write(vim.fn.json_encode(deduped))
end)

if not ok then
  io.write("[]")
end

vim.cmd("qa!")
