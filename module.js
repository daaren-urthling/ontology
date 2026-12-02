import metadata from './metadata.js';
import _ from 'lodash';
import path from 'node:path';
import fs from 'node:fs';
// import markdown from './markdown.js';
import { error, warning, info } from './notifications.js';
import RDF from './RDF.js'
import { options } from './commonOptions.js';

export default function createModuleOntology(module, workingPath, outputPath) {
    process.chdir(path.join(workingPath, module.name));
    _.assignIn(module, metadata.parseXML('Module.config'));
    if (!metadata.defined(module.localize)) {
        module.localize = "N/A";
        warning(`Missing description for module ${module.name} of application ${module.appName}`);
    }

    var dbMetadata = path.join('EFCore', 'EFSchemaObjects.xml');
    if (!fs.existsSync(dbMetadata)) {
        warning(`Module ${module.name} of application ${module.appName} has no tables defined. Module skipped.`);
        return false;
    }
    var dbObjects = metadata.parseXML(dbMetadata);
    module.tables = metadata.normalize(dbObjects.Tables, "Table");

    var docsMetadata = path.join('ModuleObjects', 'DocumentObjects.xml');
    if (!fs.existsSync(docsMetadata)) {
        warning(`Module ${module.name} of application ${module.appName} has no documents defined. Module skipped.`);
        return false;
    }

    var documentObjects = metadata.parseXML(docsMetadata);
    documentObjects = metadata.normalize(documentObjects.Documents, "Document");

    if (documentObjects.length === 0) {
        warning(`Module ${module.name} of application ${module.appName} has no documents defined. Module skipped.`);
        return false;
    }

    module.documents = [];
    documentObjects.forEach(doc => {
        if (!metadata.isBatch(doc.ViewModes)) {
            getDocumentMetadata(doc);
            createDocumentOntology(outputPath, doc, module.tables);
            module.documents.push(doc);
        }
    });

    return true;
}

function getDocumentMetadata(doc) {
    var dbtsFName = path.join("ModuleObjects", `${metadata.objectName(doc.namespace)}`, "Description", "Dbts.xml" );
    if (!fs.existsSync(dbtsFName)) {
        warning(`Document ${doc.namespace} has no DBTs defined`);
        return;
    }

    var dbts = metadata.parseXML(dbtsFName);

    if (!metadata.defined(dbts.Master)) {
        warning(`Document ${doc.namespace} has no Master DBT defined`);
        return;
    }
    doc.DBTMaster = dbts.Master;
    doc.DBTMaster.Slave = [];
    doc.DBTMaster.SlaveBuffered = [];
    if (metadata.defined(dbts.Master.Slaves)) {
        doc.DBTMaster.Slave = metadata.normalize(dbts.Master.Slaves, "Slave");
        doc.DBTMaster.SlaveBuffered = metadata.normalize(dbts.Master.Slaves, "SlaveBuffered");
    }
    delete doc.DBTMaster.Slaves;

    doc.externalPrefixes = new Set();
    var extRefFName = path.join("ModuleObjects", `${metadata.objectName(doc.namespace)}`, "Description", "ExternalReferences.xml" );
    if (!fs.existsSync(extRefFName)) {
        // no external references is not an issue
        return;
    }

    var extRef = metadata.parseXML(extRefFName);
    metadata.asArray(extRef.DBT).forEach(erDBT => {
        var referencedDBT;
        if (referencedDBT = findReferencedDBT(doc, erDBT.namespace)) {
            referencedDBT.externalRef = metadata.normalize(erDBT.ExternalReferences, "ExternalReference");
            // keep a list of external reference documents to insert prefixes at the top of the .ttl
            referencedDBT.externalRef.forEach(er => {
                 doc.externalPrefixes.add(RDF.docURI({namespace : er.namespace}));
            });
        } else {
            warning(`In document ${doc.namespace} external references contains a non-existing DBT: ${erDBT.namespace}`);
        }
    })

}

function findReferencedDBT(doc, namespace) {
    if (_.toLower(doc.DBTMaster.namespace) == _.toLower(namespace))
        return doc.DBTMaster;
    
    return (
        doc.DBTMaster.Slave.find(dbt => _.toLower(dbt.namespace) == _.toLower(namespace)) ||
        doc.DBTMaster.SlaveBuffered.find(dbt => _.toLower(dbt.namespace) == _.toLower(namespace))
    );
}

// docURI = contacts
// docName = Contacts
// docNamespace = ERP.Contacts.Documents.Contacts
function createDocumentOntology(outputPath, doc, tables) {
    if (!metadata.defined(doc.DBTMaster) ) return; // TODO gestire batch e simili
    var docName = RDF.docName(doc);
    var docURI = RDF.docURI(doc);    
    
    var content =
`
${RDF.prefixes}
${getExternalPrefixes(doc)}
@prefix ${docURI}:  <https://www.microarea.it/ontology/${docURI}#> .

<https://www.microarea.it/ontology/${docURI}>
    a owl:Ontology ;
    owl:imports <https://www.microarea.it/ontology/core> .

${docURI}:${docName} a mago:Document ;
    mago:namespace "${doc.namespace}" ;
    mago:description "${doc.localize ? RDF.turtleLiteral(doc.localize) : "N/A" }" ;
    mago:hasDBT
        ${docURI}:${RDF.dbtName(docName, doc.DBTMaster)} ,
`;
    doc.DBTMaster.Slave?.forEach( slave => {
    content += 
`       ${docURI}:${RDF.dbtName(docName, slave)} ,
`
    })
    doc.DBTMaster.SlaveBuffered?.forEach( slave => {
    content += 
`       ${docURI}:${RDF.dbtName(docName, slave)} ,
`
    });
        
    content = RDF.replaceLastWith(content, ",", ".\n");

    content += addDBT(docName, docURI, doc.DBTMaster, "DBTMaster", tables);

    doc.DBTMaster.Slave?.forEach( slave => {
        content += "\n" + addDBT(docName, docURI, slave, "DBTSlave", tables);
    })

    doc.DBTMaster.SlaveBuffered?.forEach( slave => {
        content += "\n" + addDBT(docName, docURI, slave, "DBTSlaveBuffered", tables);
    })

    try {
        fs.writeFileSync(path.join(outputPath, `${docName}.ttl`), content);
    } catch (err) {
        error(err);
    }
}

function getExternalPrefixes(doc) {
    var extPref = "";
    for (const ep of doc.externalPrefixes) {
        extPref += `@prefix ${ep}:  <https://www.microarea.it/ontology/${ep}#> .\n`
    }
    return extPref;
}

function addDBT(docName, docURI, dbt, dbtType, tables) {
    var table = findTable(dbt.Table.namespace, tables);

    if (!metadata.defined(table) || !metadata.isArray(table.Columns)) {
        warning(`Table ${dbt.Table.namespace} is not defined or has no fields.`);
        return "";
    }

    var dbtText =
`${docURI}:${RDF.dbtName(docName, dbt)} a mago:${dbtType} ;
    mago:namespace "${dbt.namespace}" ;
    mago:title "${dbt.Title?.content ? RDF.turtleLiteral(dbt.Title?.content) : "" }" ;
    mago:description "" ; 
`;

    dbtText +=
`    mago:hasField
`
    table.Columns.Column.forEach(column => {
    dbtText += 
`       ${docURI}:${RDF.fieldName(dbt, column.SchemaInfo.content)} ,
`
    });

    dbtText = RDF.replaceLastWith(dbtText, ",", ".") + "\n";

    table.Columns.Column.forEach(column => {
    dbtText += 
`${docURI}:${RDF.fieldName(dbt, column.SchemaInfo.content)} a mago:Field ;
    mago:columnName "${column.SchemaInfo.content}" ;
`   + getExtRef(dbt, column.SchemaInfo.content) +
`    mago:description "${RDF.fieldDocumentation(column)}" .

`
    });

    return dbtText;
}

function getExtRef(dbt, colName) {
    var extRefText = "";
    dbt.externalRef?.forEach(er => {
        if ( _.toLower(er.Keys?.KeySegment?.Foreign) == _.toLower(colName) ) {
            // extRefText = `    mago:externalReference  ${RDF.docURI({ namespace : er.namespace })}:${primarySegmentName(er, er.Keys?.KeySegment?.Primary)} ;\n`
            extRefText = `    mago:externalReference  ${RDF.docURI({ namespace : er.namespace })}:${RDF.docName({ namespace : er.namespace })} ;\n`
        }
    })
    return extRefText;
}

function findTable(namespace, tables) {
    var table;
    if (table = tables.find(tbl => _.toLower(tbl.namespace) == _.toLower(namespace)))
        return table;
    
    var dbMetadata = path.join(options.input, metadata.appName(namespace), metadata.moduleName(namespace),'EFCore', 'EFSchemaObjects.xml');
    if (!fs.existsSync(dbMetadata)) {
        warning(`Module ${metadata.moduleName(namespace)} of application ${metadata.appName(namespace)} has no tables defined. Table ${namespace} skipped.`);
        return null;
    }
    var dbObjects = metadata.parseXML(dbMetadata);
    table = dbObjects.Tables?.Table?.find(tbl => _.toLower(tbl.namespace) == _.toLower(namespace));

    if (table)
        tables.push(table);
    // info(`Reference to a table of another module: ${namespace}`)
    return table;
}

//#region not used
// function primarySegmentName(er, primaryColName) {
//     var extDbtsFName = path.join(options.input, metadata.appName(er.namespace), metadata.moduleName(er.namespace),"ModuleObjects", metadata.objectName(er.namespace), "Description", "Dbts.xml" );
//     if (!fs.existsSync(extDbtsFName)) {
//         warning(`Document ${er.namespace} has no DBTs defined`);
//         return `undefined_${primaryColName}`;
//     }

//     var dbts = metadata.parseXML(extDbtsFName);

//     if (!metadata.defined(dbts.Master)) {
//         warning(`Document ${er.namespace} has no Master DBT defined`);
//         return `undefined_${primaryColName}`;
//     }

//     return `${RDF.fieldName({ namespace : dbts.Master.namespace }, primaryColName)}`;
// }
//#endregion
//#region old code

// function createHelpFile(outputPath, module) {
//     var content = `[H2 ${module.appName}-${module.name}]${module.localize}\nHere the **${module.localize}** tables:\n\n`;

//     var gridContent = [["Table name", "Description"]];
//     module.dbObjects.Tables.Table.forEach(table => {
//         if (!metadata.defined(table.localize)) table.localize = "";
//         gridContent.push(
//                             [`[LINK ${metadata.dashed(metadata.compact(table.namespace))} ${metadata.objectName(table.namespace)}]`, 
//                             markdown.adjust(table.localize)]
//                         );
//     });
//     content += markdown.gridRender(gridContent);

//     module.dbObjects.Tables.Table.forEach(table => {
//         content += createTableDescription(table);
//     });
//     try {
//         fs.writeFileSync(path.join(outputPath, `${module.name}.sam`), content);
//     } catch (err) {
//         error(err);
//     }
// }

// function createTableDescription(table) {
//     var content = `[H3 ${metadata.dashed(metadata.compact(table.namespace))}]${metadata.objectName(table.namespace)}\n`;

//     content += "[H4] Base Info\n";

//     var gridContent = [
//         ["Phisical Name",           metadata.objectName(table.namespace)],
//         ["Content",                 markdown.adjust(table.localize)],
//         ["Part of the document",    partOfDocument(table.Document, metadata.appName(table.namespace))]
//     ];
//     if (metadata.defined(table.Reference) && table.Reference != '') {
//         gridContent.push(
//             ["References",          `[LINK ${metadata.dashed(metadata.compact(table.Reference))} ${table.namespace}]`]
//         );
//     }
//     content += markdown.gridRender(gridContent, { allLines: true });

//     content += "[H4] Overview\n";
//     if (!metadata.defined(table.DocumentationInfo.content)) table.DocumentationInfo.content = "";
//     content += `${markdown.adjust(table.DocumentationInfo.content)}\n`;

//     content += "[H4] Fields\n";
//     if (metadata.isArray(table.Columns)) {
//         gridContent = [["Name", "Type & Len", "M", "R/O", "D", "Description"]];
//         table.Columns.Column.forEach(column => {
//             gridContent.push([
//                 hotlink(column, metadata.appName(table.namespace)), 
//                 columnType(column), 
//                 markdown.asCheck(column.DocumentationInfo.mandatory), 
//                 markdown.asCheck(column.DocumentationInfo.readonly), 
//                 defaultValue(column), 
//                 markdown.adjust(column.DocumentationInfo.content) 
//             ])
//         });
//         content += markdown.gridRender(gridContent, { allLines: true });
//     } else {
//         content += "N/A\n";
//         console.log(`${table.namespace} has no column defined`);
//     }

//     return content;
// }

// //-----------------------------------------------------------------------------
// function mergeDBInfoData(dbObjects) {
//     dbObjects.Tables.Table.forEach(table => {
//         var dbinfoFName = path.join("ModuleObjects", "DBInfo",  `${metadata.objectName(table.namespace)}.xml`);
//         if (!fs.existsSync(dbinfoFName)) {
//             return;
//         }
//         var dbInfoData = metadata.parseXML(dbinfoFName);
//         if (metadata.defined(dbInfoData.localize)) table.localize = dbInfoData.localize;
//         if (metadata.defined(dbInfoData.Reference)) table.Reference = dbInfoData.Reference;
//         if (metadata.defined(dbInfoData.Document)) table.Document = dbInfoData.Document;

//         if (metadata.isArray(table.Columns)) {
//             table.Columns.Column.forEach(column => {
//                 var colInfo = lookup(column.SchemaInfo.content, dbInfoData);
//                 if (metadata.defined(colInfo.Reference) && colInfo.Reference != "") 
//                     column.Reference = colInfo.Reference;
//             });
//         }
//     });
// }

// //-----------------------------------------------------------------------------
// function partOfDocument(documentList, appName) {
//     if (!metadata.defined(documentList) || documentList == "") {
//         return "N/A";
//     }
//     var documents = documentList.split(",");
//     var output="";
//     documents.forEach(document => {
//         if (document.includes('/')) {
//             output += `${appName}.${document.split('/')[0]}.${document.split('/')[1]}[BR]`;
//         } else {
//             output += `${metadata.compact(document)}[BR]`;
//         }
//     });

//     return output;
// }

// //-----------------------------------------------------------------------------
// function columnType(column) {
//     if (column.SchemaInfo.type == "String") {
//         return `String ${column.SchemaInfo.length}`;
//     } else if (column.SchemaInfo.type == "Enum") {
//         return column.SchemaInfo.enumname;
//     }
//     return column.SchemaInfo.type;
// }

// //-----------------------------------------------------------------------------
// function defaultValue(column) {
//     if (column.SchemaInfo.type == "Date" || column.SchemaInfo.type == "DateTime" ) {
//         if (column.SchemaInfo.defaultvalue == "1799-12-31T00:00:00") return "empty";
//     }
//     return column.SchemaInfo.defaultvalue;
// }

// //-----------------------------------------------------------------------------
// function lookup(columnName, dbInfo) {
//     if (!metadata.isArray(dbInfo.Fields)) return {};
//     var colInfo = {};
//     dbInfo.Fields.Column.every(column => {
//         if (column.Name == columnName) {
//             colInfo = column;
//             return false;
//         }
//         return true;
//     });

//     return colInfo;
// }

// //-----------------------------------------------------------------------------
// function hotlink(column, appName) {
//     if (metadata.defined(column.Reference)) {
//         if (column.Reference.includes('/')) {
//             return `[LINK ${appName}-${column.Reference.split('/')[0]}-${column.Reference.split('/')[1]} ${column.SchemaInfo.content}]`;
//         }
//         return `[LINK ${metadata.dashed(metadata.compact(column.Reference))} ${column.SchemaInfo.content}]`;
//     }
//     return column.SchemaInfo.content;
// }

//#endregion